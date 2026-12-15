package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

type Server struct {
	manager   *Manager
	globalKey string
	version   string
}

func newHTTPHandler(manager *Manager, globalKey, version string) http.Handler {
	s := &Server{manager: manager, globalKey: globalKey, version: version}
	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("POST /instance/create", s.requireGlobalKey(s.handleCreateInstance))
	mux.HandleFunc("DELETE /instance/delete/{id}", s.requireGlobalKey(s.handleDeleteInstance))
	mux.HandleFunc("POST /instance/connect", s.handleConnect)
	mux.HandleFunc("GET /instance/status", s.handleStatus)
	mux.HandleFunc("DELETE /instance/logout", s.handleLogout)

	mux.HandleFunc("POST /send/text", s.handleSendText)
	mux.HandleFunc("POST /send/media", s.handleSendMedia)
	mux.HandleFunc("POST /send/sticker", s.handleSendSticker)
	mux.HandleFunc("POST /send/poll", s.handleSendPoll)

	mux.HandleFunc("POST /message/markread", s.handleMarkRead)
	mux.HandleFunc("POST /message/presence", s.handlePresence)
	mux.HandleFunc("POST /message/react", s.handleReact)
	mux.HandleFunc("POST /message/delete", s.handleDeleteMessage)
	mux.HandleFunc("POST /message/downloadmedia", s.handleDownloadMedia)

	mux.HandleFunc("POST /chat/history-sync", s.handleHistorySync)
	mux.HandleFunc("POST /user/avatar", s.handleAvatar)
	mux.HandleFunc("GET /group/list", s.handleGroupList)
	mux.HandleFunc("POST /group/info", s.handleGroupInfo)

	return mux
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeData(w http.ResponseWriter, data any) {
	writeJSON(w, http.StatusOK, map[string]any{"data": data})
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}

func writeManagerErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errInstanceNotFound):
		writeErr(w, http.StatusUnauthorized, "invalid instance token")
	case errors.Is(err, errNotConnected):
		writeErr(w, http.StatusConflict, "instance is not connected")
	default:
		writeErr(w, http.StatusBadGateway, err.Error())
	}
}

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 4<<20))
	if err := dec.Decode(dst); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func (s *Server) requireGlobalKey(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		got := r.Header.Get("apikey")
		if got == "" || subtle.ConstantTimeCompare([]byte(got), []byte(s.globalKey)) != 1 {
			writeErr(w, http.StatusUnauthorized, "invalid api key")
			return
		}
		next(w, r)
	}
}

func (s *Server) instanceToken(w http.ResponseWriter, r *http.Request) (string, bool) {
	tok := strings.TrimSpace(r.Header.Get("apikey"))
	if tok == "" {
		writeErr(w, http.StatusUnauthorized, "missing instance token")
		return "", false
	}
	return tok, true
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "version": s.version})
}

func (s *Server) handleCreateInstance(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name  string `json:"name"`
		Token string `json:"token"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	row, err := s.manager.Create(r.Context(), strings.TrimSpace(body.Name), strings.TrimSpace(body.Token))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeData(w, map[string]any{"id": row.ID, "name": row.Name})
}

func (s *Server) handleDeleteInstance(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeErr(w, http.StatusBadRequest, "missing instance id")
		return
	}
	if err := s.manager.Delete(r.Context(), id); err != nil {
		if errors.Is(err, errInstanceNotFound) {
			writeErr(w, http.StatusNotFound, "instance not found")
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeData(w, map[string]any{"deleted": true})
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	var body struct {
		WebhookURL string   `json:"webhookUrl"`
		Subscribe  []string `json:"subscribe"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	if err := s.manager.Connect(r.Context(), tok, strings.TrimSpace(body.WebhookURL)); err != nil {
		writeManagerErr(w, err)
		return
	}
	writeData(w, map[string]any{"connecting": true})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	connected, loggedIn, err := s.manager.Status(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	writeData(w, map[string]any{"Connected": connected, "LoggedIn": loggedIn})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	if err := s.manager.Logout(r.Context(), tok); err != nil {
		writeManagerErr(w, err)
		return
	}
	writeData(w, map[string]any{"loggedOut": true})
}

func buildContextInfo(replyTo string, mentions []string) *waE2E.ContextInfo {
	if replyTo == "" && len(mentions) == 0 {
		return nil
	}
	ci := &waE2E.ContextInfo{}
	if replyTo != "" {
		ci.StanzaID = proto.String(replyTo)
	}
	if len(mentions) > 0 {
		ci.MentionedJID = mentions
	}
	return ci
}

func sendResponseData(resp whatsmeow.SendResponse, msg *waE2E.Message) map[string]any {
	out := map[string]any{
		"Info": map[string]any{
			"ID":        resp.ID,
			"Timestamp": resp.Timestamp.UTC().Format(time.RFC3339Nano),
		},
	}
	if msg != nil {
		out["Message"] = msg
	}
	return out
}

func (s *Server) handleSendText(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number       string   `json:"number"`
		Text         string   `json:"text"`
		Quoted       *struct{ MessageID string `json:"messageId"` } `json:"quoted"`
		MentionedJID []string `json:"mentionedJid"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	to, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	replyTo := ""
	if body.Quoted != nil {
		replyTo = strings.TrimSpace(body.Quoted.MessageID)
	}
	var msg *waE2E.Message
	if ci := buildContextInfo(replyTo, body.MentionedJID); ci != nil {
		msg = &waE2E.Message{
			ExtendedTextMessage: &waE2E.ExtendedTextMessage{
				Text:        proto.String(body.Text),
				ContextInfo: ci,
			},
		}
	} else {
		msg = &waE2E.Message{Conversation: proto.String(body.Text)}
	}
	resp, err := cli.SendMessage(r.Context(), to, msg)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, sendResponseData(resp, msg))
}

func (s *Server) handleSendMedia(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid multipart form")
		return
	}
	if r.MultipartForm != nil {
		defer r.MultipartForm.RemoveAll()
	}
	to, err := parseJID(r.FormValue("number"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	kind := strings.TrimSpace(r.FormValue("type"))
	fileName := strings.TrimSpace(r.FormValue("filename"))
	caption := r.FormValue("caption")
	replyTo := strings.TrimSpace(r.FormValue("quoted.messageId"))
	gifPlayback := r.FormValue("gifPlayback") == "true"
	var mentions []string
	if r.MultipartForm != nil {
		mentions = r.MultipartForm.Value["mentionedJid"]
	}

	file, header, err := r.FormFile("file")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "missing file field")
		return
	}
	defer file.Close()
	bytesData, err := io.ReadAll(file)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "could not read uploaded file")
		return
	}
	mimeType := header.Header.Get("Content-Type")
	if fileName == "" {
		fileName = header.Filename
	}
	ci := buildContextInfo(replyTo, mentions)

	var (
		msg        *waE2E.Message
		uploadType whatsmeow.MediaType
		seconds    uint32
		waveform   []byte
	)
	switch kind {
	case "image":
		uploadType = whatsmeow.MediaImage
		mimeType = fallbackMime(mimeType, "image/jpeg")
	case "video":
		uploadType = whatsmeow.MediaVideo
		mimeType = fallbackMime(mimeType, "video/mp4")
	case "audio":
		uploadType = whatsmeow.MediaAudio
		bytesData, mimeType, seconds, waveform = convertAudioToOpus(r.Context(), bytesData, mimeType)
	case "document":
		uploadType = whatsmeow.MediaDocument
		mimeType = fallbackMime(mimeType, "application/octet-stream")
	default:
		writeErr(w, http.StatusBadRequest, "unsupported media type")
		return
	}

	uploaded, err := cli.Upload(r.Context(), bytesData, uploadType)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}

	switch kind {
	case "image":
		msg = &waE2E.Message{
			ImageMessage: &waE2E.ImageMessage{
				URL:           proto.String(uploaded.URL),
				DirectPath:    proto.String(uploaded.DirectPath),
				MediaKey:      uploaded.MediaKey,
				Mimetype:      proto.String(mimeType),
				Caption:       proto.String(caption),
				FileEncSHA256: uploaded.FileEncSHA256,
				FileSHA256:    uploaded.FileSHA256,
				FileLength:    proto.Uint64(uploaded.FileLength),
				ContextInfo:   ci,
			},
		}
	case "video":
		msg = &waE2E.Message{
			VideoMessage: &waE2E.VideoMessage{
				URL:           proto.String(uploaded.URL),
				DirectPath:    proto.String(uploaded.DirectPath),
				MediaKey:      uploaded.MediaKey,
				Mimetype:      proto.String(mimeType),
				Caption:       proto.String(caption),
				GifPlayback:   proto.Bool(gifPlayback),
				FileEncSHA256: uploaded.FileEncSHA256,
				FileSHA256:    uploaded.FileSHA256,
				FileLength:    proto.Uint64(uploaded.FileLength),
				ContextInfo:   ci,
			},
		}
	case "audio":
		msg = &waE2E.Message{
			AudioMessage: &waE2E.AudioMessage{
				URL:           proto.String(uploaded.URL),
				DirectPath:    proto.String(uploaded.DirectPath),
				MediaKey:      uploaded.MediaKey,
				Mimetype:      proto.String(mimeType),
				PTT:           proto.Bool(true),
				Seconds:       proto.Uint32(seconds),
				Waveform:      waveform,
				FileEncSHA256: uploaded.FileEncSHA256,
				FileSHA256:    uploaded.FileSHA256,
				FileLength:    proto.Uint64(uploaded.FileLength),
				ContextInfo:   ci,
			},
		}
	case "document":
		msg = &waE2E.Message{
			DocumentMessage: &waE2E.DocumentMessage{
				URL:           proto.String(uploaded.URL),
				DirectPath:    proto.String(uploaded.DirectPath),
				MediaKey:      uploaded.MediaKey,
				Mimetype:      proto.String(mimeType),
				FileName:      proto.String(fileName),
				Title:         proto.String(fileName),
				Caption:       proto.String(caption),
				FileEncSHA256: uploaded.FileEncSHA256,
				FileSHA256:    uploaded.FileSHA256,
				FileLength:    proto.Uint64(uploaded.FileLength),
				ContextInfo:   ci,
			},
		}
	}

	resp, err := cli.SendMessage(r.Context(), to, msg)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, sendResponseData(resp, msg))
}

func (s *Server) handleSendSticker(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number  string `json:"number"`
		Sticker string `json:"sticker"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	to, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	data, mimeType, err := fetchStickerBytes(r.Context(), body.Sticker)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	uploaded, err := cli.Upload(r.Context(), data, whatsmeow.MediaImage)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	msg := &waE2E.Message{
		StickerMessage: &waE2E.StickerMessage{
			URL:           proto.String(uploaded.URL),
			DirectPath:    proto.String(uploaded.DirectPath),
			MediaKey:      uploaded.MediaKey,
			Mimetype:      proto.String(mimeType),
			FileEncSHA256: uploaded.FileEncSHA256,
			FileSHA256:    uploaded.FileSHA256,
			FileLength:    proto.Uint64(uploaded.FileLength),
		},
	}
	resp, err := cli.SendMessage(r.Context(), to, msg)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, sendResponseData(resp, msg))
}

func (s *Server) handleSendPoll(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number    string   `json:"number"`
		Question  string   `json:"question"`
		Options   []string `json:"options"`
		MaxAnswer int      `json:"maxAnswer"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	to, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if body.MaxAnswer < 1 {
		body.MaxAnswer = 1
	}
	msg := cli.BuildPollCreation(body.Question, body.Options, body.MaxAnswer)
	resp, err := cli.SendMessage(r.Context(), to, msg)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, sendResponseData(resp, msg))
}

func (s *Server) handleMarkRead(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		ID     []string `json:"id"`
		Number string   `json:"number"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	chat, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ids := make([]types.MessageID, len(body.ID))
	for i, id := range body.ID {
		ids[i] = types.MessageID(id)
	}
	sender := types.EmptyJID
	if chat.Server != types.GroupServer {
		sender = chat
	}
	if err := cli.MarkRead(r.Context(), ids, time.Now(), chat, sender); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"read": true})
}

func (s *Server) handlePresence(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number  string `json:"number"`
		State   string `json:"state"`
		IsAudio bool   `json:"isAudio"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	chat, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	state := types.ChatPresencePaused
	if body.State == "composing" {
		state = types.ChatPresenceComposing
	}
	media := types.ChatPresenceMediaText
	if body.IsAudio {
		media = types.ChatPresenceMediaAudio
	}
	if err := cli.SendChatPresence(r.Context(), chat, state, media); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"sent": true})
}

func (s *Server) handleReact(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number      string `json:"number"`
		ID          string `json:"id"`
		FromMe      bool   `json:"fromMe"`
		Reaction    string `json:"reaction"`
		Participant string `json:"participant"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	chat, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	var sender types.JID
	if body.FromMe && cli.Store.ID != nil {
		sender = cli.Store.ID.ToNonAD()
	} else if body.Participant != "" {
		sender, _ = parseJID(body.Participant)
	} else {
		sender = chat
	}
	msg := cli.BuildReaction(chat, sender, types.MessageID(body.ID), body.Reaction)
	if _, err := cli.SendMessage(r.Context(), chat, msg); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"reacted": true})
}

func (s *Server) handleDeleteMessage(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number    string `json:"number"`
		Chat      string `json:"chat"`
		MessageID string `json:"messageId"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	target := body.Chat
	if target == "" {
		target = body.Number
	}
	chat, err := parseJID(target)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	msg := cli.BuildRevoke(chat, types.EmptyJID, types.MessageID(body.MessageID))
	if _, err := cli.SendMessage(r.Context(), chat, msg); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"deleted": true})
}

func (s *Server) handleDownloadMedia(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Message json.RawMessage `json:"message"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	dl, mimeType, err := decodeDownloadable(body.Message)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	data, err := cli.Download(r.Context(), dl)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"base64": toDataURL(mimeType, data)})
}

func (s *Server) handleHistorySync(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		MessageInfo struct {
			Chat      string `json:"Chat"`
			IsFromMe  bool   `json:"IsFromMe"`
			IsGroup   bool   `json:"IsGroup"`
			ID        string `json:"ID"`
			Timestamp string `json:"Timestamp"`
		} `json:"messageInfo"`
		Count int `json:"count"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	chat, err := parseJID(body.MessageInfo.Chat)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ts, err := time.Parse(time.RFC3339Nano, body.MessageInfo.Timestamp)
	if err != nil {
		ts = time.Now().UTC()
	}
	if body.Count <= 0 {
		body.Count = 50
	}
	info := &types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:     chat,
			IsFromMe: body.MessageInfo.IsFromMe,
			IsGroup:  body.MessageInfo.IsGroup,
		},
		ID:        types.MessageID(body.MessageInfo.ID),
		Timestamp: ts,
	}
	msg := cli.BuildHistorySyncRequest(info, body.Count)
	if _, err := cli.SendPeerMessage(r.Context(), msg); err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, map[string]any{"requested": true})
}

func (s *Server) handleAvatar(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		Number  string `json:"number"`
		Preview bool   `json:"preview"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	jid, err := parseJID(body.Number)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	pic, err := cli.GetProfilePictureInfo(r.Context(), jid, &whatsmeow.GetProfilePictureParams{Preview: body.Preview})
	if err != nil || pic == nil {
		writeErr(w, http.StatusNotFound, "no profile picture")
		return
	}
	writeData(w, map[string]any{"url": pic.URL, "id": pic.ID})
}

func (s *Server) handleGroupList(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	groups, err := cli.GetJoinedGroups(r.Context())
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	writeData(w, groups)
}

func (s *Server) handleGroupInfo(w http.ResponseWriter, r *http.Request) {
	tok, ok := s.instanceToken(w, r)
	if !ok {
		return
	}
	_, cli, err := s.manager.ClientForToken(r.Context(), tok)
	if err != nil {
		writeManagerErr(w, err)
		return
	}
	var body struct {
		GroupJID string `json:"groupJid"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid json")
		return
	}
	jid, err := parseJID(body.GroupJID)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	info, err := cli.GetGroupInfo(r.Context(), jid)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	writeData(w, info)
}
