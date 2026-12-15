package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	qrcode "github.com/skip2/go-qrcode"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
)

func TestParseJID(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"5511999999999", "5511999999999@s.whatsapp.net"},
		{"+55 (11) 99999-9999", "5511999999999@s.whatsapp.net"},
		{"5511999999999:12@s.whatsapp.net", "5511999999999@s.whatsapp.net"},
		{"120363000000000000@g.us", "120363000000000000@g.us"},
		{"1234567890@lid", "1234567890@lid"},
	}
	for _, tc := range cases {
		got, err := parseJID(tc.in)
		if err != nil {
			t.Fatalf("parseJID(%q): %v", tc.in, err)
		}
		if got.String() != tc.want {
			t.Fatalf("parseJID(%q) = %q, want %q", tc.in, got.String(), tc.want)
		}
	}
	if _, err := parseJID(""); err == nil {
		t.Fatal("expected error for empty jid")
	}
}

func TestWaveformFromPCM(t *testing.T) {
	// 640 samples of a 400 Hz sine wave at 8 kHz.
	pcm := make([]byte, 640*2)
	for i := 0; i < 640; i++ {
		v := int16(math.Sin(2*math.Pi*float64(i)/20) * 16000)
		binary.LittleEndian.PutUint16(pcm[2*i:], uint16(v))
	}
	wave := waveformFromPCM(pcm, voiceWaveformBars)
	if len(wave) != voiceWaveformBars {
		t.Fatalf("waveform length = %d, want %d", len(wave), voiceWaveformBars)
	}
	maxVal := byte(0)
	for _, b := range wave {
		if b > 100 {
			t.Fatalf("bar out of range: %d", b)
		}
		if b > maxVal {
			maxVal = b
		}
	}
	if maxVal != 100 {
		t.Fatalf("peak bar = %d, want 100", maxVal)
	}
}

func TestDecodeDownloadableAndJSONContract(t *testing.T) {
	img := &waE2E.Message{
		ImageMessage: &waE2E.ImageMessage{
			URL:        proto.String("https://mmg.whatsapp.net/v/t62.7118-24/abc"),
			DirectPath: proto.String("/v/t62.7118-24/abc"),
			Mimetype:   proto.String("image/png"),
			MediaKey:   []byte{1, 2, 3, 4},
		},
	}
	raw, err := json.Marshal(img)
	if err != nil {
		t.Fatalf("marshal waE2E.Message: %v", err)
	}
	if !strings.Contains(string(raw), `"imageMessage"`) || !strings.Contains(string(raw), `"directPath"`) {
		t.Fatalf("unexpected waE2E json shape: %s", string(raw))
	}
	dl, mimeType, err := decodeDownloadable(raw)
	if err != nil {
		t.Fatalf("decodeDownloadable: %v", err)
	}
	if dl == nil || mimeType != "image/png" {
		t.Fatalf("got (%v, %q), want non-nil image/png", dl, mimeType)
	}
}

func TestJIDJSONSerialization(t *testing.T) {
	info := types.MessageInfo{
		MessageSource: types.MessageSource{
			Chat:     types.NewJID("5511999999999", types.DefaultUserServer),
			Sender:   types.NewJID("5511999999999", types.DefaultUserServer),
			IsFromMe: false,
		},
		ID:       "MSG1",
		PushName: "Ana",
	}
	raw, err := json.Marshal(info)
	if err != nil {
		t.Fatalf("marshal MessageInfo: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if parsed["Chat"] != "5511999999999@s.whatsapp.net" || parsed["ID"] != "MSG1" || parsed["PushName"] != "Ana" {
		t.Fatalf("unexpected MessageInfo json: %s", string(raw))
	}
}

func TestQREncodeDataURL(t *testing.T) {
	png, err := qrcode.Encode("2@test-qr-payload", qrcode.Medium, 256)
	if err != nil {
		t.Fatalf("encode qr: %v", err)
	}
	url := toDataURL("image/png", png)
	if !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("unexpected prefix: %s", url[:30])
	}
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(url, "data:image/png;base64,"))
	if err != nil || !bytes.HasPrefix(decoded, []byte{0x89, 'P', 'N', 'G'}) {
		t.Fatal("decoded bytes are not a valid PNG")
	}
}

func TestHTTPLifecycleAndPersistence(t *testing.T) {
	dir := t.TempDir()
	ctx := context.Background()
	st, err := openStore(ctx, dir, waLog.Noop)
	if err != nil {
		t.Fatalf("openStore: %v", err)
	}
	mgr := newManager(ctx, st, newWebhookSender(), waLog.Noop)
	srv := httptest.NewServer(newHTTPHandler(mgr, "secret-global-key", "test"))
	defer func() {
		srv.Close()
		mgr.Close()
	}()

	// Health check requires no key.
	res, err := http.Get(srv.URL + "/health")
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /health: %v status=%v", err, res)
	}
	_ = res.Body.Close()

	// Create without key -> 401.
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/instance/create", strings.NewReader(`{"name":"Sales","token":"tok-1"}`))
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without key, got %v", res.StatusCode)
	}
	_ = res.Body.Close()

	// Create with global key -> 200 with data.id.
	req, _ = http.NewRequest(http.MethodPost, srv.URL+"/instance/create", strings.NewReader(`{"name":"Sales","token":"tok-1"}`))
	req.Header.Set("apikey", "secret-global-key")
	req.Header.Set("Content-Type", "application/json")
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("POST /instance/create: %v status=%d", err, res.StatusCode)
	}
	var created struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	_ = res.Body.Close()
	if created.Data.ID == "" {
		t.Fatal("expected non-empty instance id")
	}

	// Status with instance token -> Connected: false, LoggedIn: false.
	req, _ = http.NewRequest(http.MethodGet, srv.URL+"/instance/status", nil)
	req.Header.Set("apikey", "tok-1")
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET /instance/status: %v status=%d", err, res.StatusCode)
	}
	var status struct {
		Data struct {
			Connected bool `json:"Connected"`
			LoggedIn  bool `json:"LoggedIn"`
		} `json:"data"`
	}
	_ = json.NewDecoder(res.Body).Decode(&status)
	_ = res.Body.Close()
	if status.Data.Connected || status.Data.LoggedIn {
		t.Fatalf("expected disconnected status, got %+v", status.Data)
	}

	// Re-open SQLite from disk and verify persistence.
	mgr.Close()
	st2, err := openStore(ctx, dir, waLog.Noop)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()
	row, err := st2.GetByToken(ctx, "tok-1")
	if err != nil || row == nil || row.ID != created.Data.ID {
		t.Fatalf("persisted row mismatch: %+v err=%v", row, err)
	}

	// Delete instance.
	mgr2 := newManager(ctx, st2, newWebhookSender(), waLog.Noop)
	srv2 := httptest.NewServer(newHTTPHandler(mgr2, "secret-global-key", "test"))
	defer srv2.Close()

	req, _ = http.NewRequest(http.MethodDelete, srv2.URL+"/instance/delete/"+created.Data.ID, nil)
	req.Header.Set("apikey", "secret-global-key")
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("DELETE /instance/delete: %v status=%d", err, res.StatusCode)
	}
	_ = res.Body.Close()

	// Deleted token is rejected.
	req, _ = http.NewRequest(http.MethodGet, srv2.URL+"/instance/status", nil)
	req.Header.Set("apikey", "tok-1")
	res, err = http.DefaultClient.Do(req)
	if err != nil || res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after delete, got %d", res.StatusCode)
	}
	_ = res.Body.Close()
}
