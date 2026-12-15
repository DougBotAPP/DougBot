package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/google/uuid"
	qrcode "github.com/skip2/go-qrcode"
	"go.mau.fi/whatsmeow"
	waStore "go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
)

var (
	errInstanceNotFound = errors.New("instance not found")
	errNotConnected     = errors.New("instance is not connected")
)

type cachedGroupName struct {
	name string
	at   time.Time
}

type instanceSession struct {
	mu           sync.Mutex
	row          InstanceRow
	client       *whatsmeow.Client
	qrCancel     context.CancelFunc
	groupNames   map[string]cachedGroupName
	eventHandler uint32
}

type Manager struct {
	mu       sync.RWMutex
	store    *Store
	webhooks *WebhookSender
	waLogger waLog.Logger
	rootCtx  context.Context
	byID     map[string]*instanceSession
	byToken  map[string]*instanceSession
}

func newManager(ctx context.Context, st *Store, webhooks *WebhookSender, waLogger waLog.Logger) *Manager {
	return &Manager{
		store:    st,
		webhooks: webhooks,
		waLogger: waLogger,
		rootCtx:  ctx,
		byID:     make(map[string]*instanceSession),
		byToken:  make(map[string]*instanceSession),
	}
}

func (m *Manager) Create(ctx context.Context, name, token string) (InstanceRow, error) {
	if name == "" || token == "" {
		return InstanceRow{}, errors.New("name and token are required")
	}
	existing, err := m.store.GetByToken(ctx, token)
	if err != nil {
		return InstanceRow{}, err
	}
	if existing != nil {
		return *existing, nil
	}
	row := InstanceRow{
		ID:        uuid.NewString(),
		Name:      name,
		Token:     token,
		CreatedAt: time.Now().UTC(),
	}
	if err := m.store.CreateInstance(ctx, row); err != nil {
		return InstanceRow{}, err
	}
	return row, nil
}

func (m *Manager) getOrLoadByToken(ctx context.Context, token string) (*instanceSession, error) {
	m.mu.RLock()
	sess, ok := m.byToken[token]
	m.mu.RUnlock()
	if ok {
		return sess, nil
	}
	row, err := m.store.GetByToken(ctx, token)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, errInstanceNotFound
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if sess, ok := m.byToken[token]; ok {
		return sess, nil
	}
	sess = &instanceSession{
		row:        *row,
		groupNames: make(map[string]cachedGroupName),
	}
	m.byID[row.ID] = sess
	m.byToken[row.Token] = sess
	return sess, nil
}

func (m *Manager) ensureClientLocked(ctx context.Context, sess *instanceSession) (*whatsmeow.Client, error) {
	if sess.client != nil {
		return sess.client, nil
	}
	var device *waStore.Device
	if sess.row.JID != "" {
		if jid, err := types.ParseJID(sess.row.JID); err == nil {
			d, err := m.store.container.GetDevice(ctx, jid)
			if err != nil {
				return nil, fmt.Errorf("load device %s: %w", sess.row.JID, err)
			}
			device = d
		}
	}
	if device == nil {
		device = m.store.container.NewDevice()
	}
	cli := whatsmeow.NewClient(device, m.waLogger)
	sess.client = cli
	sess.eventHandler = cli.AddEventHandler(func(evt any) {
		m.handleEvent(sess, evt)
	})
	return cli, nil
}

func (m *Manager) Connect(ctx context.Context, token, webhookURL string) error {
	sess, err := m.getOrLoadByToken(ctx, token)
	if err != nil {
		return err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()

	if webhookURL != "" && webhookURL != sess.row.WebhookURL {
		if err := m.store.UpdateWebhook(ctx, sess.row.ID, webhookURL); err != nil {
			return err
		}
		sess.row.WebhookURL = webhookURL
	}

	cli, err := m.ensureClientLocked(ctx, sess)
	if err != nil {
		return err
	}

	if cli.Store.ID != nil {
		if cli.IsConnected() && cli.IsLoggedIn() {
			// Already live: notify the caller immediately so a restarted server catches up.
			m.emit(sess, "Connected", "", map[string]any{
				"jid":      cli.Store.ID.String(),
				"pushName": cli.Store.PushName,
			})
			return nil
		}
		if cli.IsConnected() {
			cli.Disconnect()
		}
		return cli.Connect()
	}

	// Not paired yet: open a fresh QR channel and stream codes to the webhook.
	if sess.qrCancel != nil {
		sess.qrCancel()
		sess.qrCancel = nil
	}
	if cli.IsConnected() {
		cli.Disconnect()
	}

	qrCtx, cancel := context.WithCancel(m.rootCtx)
	sess.qrCancel = cancel
	qrChan, err := cli.GetQRChannel(qrCtx)
	if err != nil {
		cancel()
		sess.qrCancel = nil
		return fmt.Errorf("qr channel: %w", err)
	}
	if err := cli.Connect(); err != nil {
		cancel()
		sess.qrCancel = nil
		return fmt.Errorf("connect for qr: %w", err)
	}

	go func() {
		defer cancel()
		for item := range qrChan {
			switch item.Event {
			case "code":
				png, err := qrcode.Encode(item.Code, qrcode.Medium, 256)
				if err != nil {
					log.Printf("[whatsapp-local] encode qr for %s: %v", sess.row.ID, err)
					continue
				}
				m.emit(sess, "QRCode", "", map[string]any{
					"qrcode": toDataURL("image/png", png),
					"code":   item.Code,
				})
			case "timeout":
				m.emit(sess, "QRTimeout", "", map[string]any{})
			case "success":
				return
			case "error", "err-client-outdated", "err-scanned-without-multidevice":
				log.Printf("[whatsapp-local] qr error for %s: %s (%v)", sess.row.ID, item.Event, item.Error)
				m.emit(sess, "QRTimeout", "", map[string]any{})
				return
			}
		}
	}()
	return nil
}

func (m *Manager) Status(ctx context.Context, token string) (connected, loggedIn bool, err error) {
	sess, err := m.getOrLoadByToken(ctx, token)
	if err != nil {
		return false, false, err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.client == nil {
		return false, false, nil
	}
	return sess.client.IsConnected(), sess.client.IsLoggedIn(), nil
}

func (m *Manager) Logout(ctx context.Context, token string) error {
	sess, err := m.getOrLoadByToken(ctx, token)
	if err != nil {
		return err
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.qrCancel != nil {
		sess.qrCancel()
		sess.qrCancel = nil
	}
	if sess.client != nil {
		if sess.client.IsLoggedIn() {
			if err := sess.client.Logout(ctx); err != nil {
				sess.client.Disconnect()
				_ = sess.client.Store.Delete(ctx)
			}
		} else {
			sess.client.Disconnect()
			if sess.client.Store.ID != nil {
				_ = sess.client.Store.Delete(ctx)
			}
		}
		sess.client.RemoveEventHandler(sess.eventHandler)
		sess.client = nil
	}
	sess.row.JID = ""
	return m.store.UpdateJID(ctx, sess.row.ID, "")
}

func (m *Manager) Delete(ctx context.Context, id string) error {
	m.mu.Lock()
	sess := m.byID[id]
	if sess != nil {
		delete(m.byID, id)
		delete(m.byToken, sess.row.Token)
	}
	m.mu.Unlock()

	if sess != nil {
		sess.mu.Lock()
		if sess.qrCancel != nil {
			sess.qrCancel()
			sess.qrCancel = nil
		}
		if sess.client != nil {
			if sess.client.IsLoggedIn() {
				if err := sess.client.Logout(ctx); err != nil {
					sess.client.Disconnect()
					_ = sess.client.Store.Delete(ctx)
				}
			} else {
				sess.client.Disconnect()
				if sess.client.Store.ID != nil {
					_ = sess.client.Store.Delete(ctx)
				}
			}
			sess.client.RemoveEventHandler(sess.eventHandler)
			sess.client = nil
		}
		sess.mu.Unlock()
	} else {
		row, err := m.store.GetByID(ctx, id)
		if err != nil {
			return err
		}
		if row == nil {
			return errInstanceNotFound
		}
		if row.JID != "" {
			if jid, err := types.ParseJID(row.JID); err == nil {
				if dev, err := m.store.container.GetDevice(ctx, jid); err == nil && dev != nil {
					_ = dev.Delete(ctx)
				}
			}
		}
	}

	return m.store.DeleteInstance(ctx, id)
}

func (m *Manager) ClientForToken(ctx context.Context, token string) (*instanceSession, *whatsmeow.Client, error) {
	sess, err := m.getOrLoadByToken(ctx, token)
	if err != nil {
		return nil, nil, err
	}
	sess.mu.Lock()
	cli := sess.client
	sess.mu.Unlock()
	if cli == nil || !cli.IsConnected() {
		return nil, nil, errNotConnected
	}
	return sess, cli, nil
}

func (m *Manager) ReconnectAll(ctx context.Context) {
	rows, err := m.store.ListInstances(ctx)
	if err != nil {
		log.Printf("[whatsapp-local] list saved instances: %v", err)
		return
	}
	for _, row := range rows {
		if row.JID == "" {
			continue
		}
		if err := m.Connect(ctx, row.Token, row.WebhookURL); err != nil {
			log.Printf("[whatsapp-local] reconnect %s (%s): %v", row.Name, row.ID, err)
		}
	}
}

func (m *Manager) Close() {
	m.mu.RLock()
	sessions := make([]*instanceSession, 0, len(m.byID))
	for _, s := range m.byID {
		sessions = append(sessions, s)
	}
	m.mu.RUnlock()

	for _, sess := range sessions {
		sess.mu.Lock()
		if sess.qrCancel != nil {
			sess.qrCancel()
			sess.qrCancel = nil
		}
		if sess.client != nil {
			sess.client.Disconnect()
		}
		sess.mu.Unlock()
	}
	_ = m.store.Close()
}

func (m *Manager) emit(sess *instanceSession, event, state string, data any) {
	m.webhooks.Send(m.rootCtx, sess.row.WebhookURL, WebhookEnvelope{
		Event:         event,
		State:         state,
		Data:          data,
		InstanceID:    sess.row.ID,
		InstanceToken: sess.row.Token,
		InstanceName:  sess.row.Name,
	})
}

func (m *Manager) getGroupName(sess *instanceSession, cli *whatsmeow.Client, chat types.JID) string {
	key := chat.String()
	sess.mu.Lock()
	if cached, ok := sess.groupNames[key]; ok && time.Since(cached.at) < 5*time.Minute {
		sess.mu.Unlock()
		return cached.name
	}
	sess.mu.Unlock()

	ctx, cancel := context.WithTimeout(m.rootCtx, 5*time.Second)
	defer cancel()
	info, err := cli.GetGroupInfo(ctx, chat)
	if err != nil || info == nil {
		return ""
	}
	sess.mu.Lock()
	sess.groupNames[key] = cachedGroupName{name: info.Name, at: time.Now()}
	sess.mu.Unlock()
	return info.Name
}

func (m *Manager) handleEvent(sess *instanceSession, raw any) {
	switch evt := raw.(type) {
	case *events.PairSuccess:
		jid := evt.ID.String()
		sess.mu.Lock()
		sess.row.JID = jid
		pushName := ""
		if sess.client != nil && sess.client.Store != nil {
			pushName = sess.client.Store.PushName
		}
		sess.mu.Unlock()
		_ = m.store.UpdateJID(m.rootCtx, sess.row.ID, jid)
		m.emit(sess, "PairSuccess", "", map[string]any{
			"jid":      jid,
			"pushName": pushName,
		})
	case *events.Connected:
		sess.mu.Lock()
		var jid, pushName string
		if sess.client != nil && sess.client.Store != nil && sess.client.Store.ID != nil {
			jid = sess.client.Store.ID.String()
			pushName = sess.client.Store.PushName
			if sess.row.JID != jid {
				sess.row.JID = jid
				_ = m.store.UpdateJID(m.rootCtx, sess.row.ID, jid)
			}
		}
		sess.mu.Unlock()
		if jid != "" {
			m.emit(sess, "Connected", "", map[string]any{
				"jid":      jid,
				"pushName": pushName,
			})
		}
	case *events.LoggedOut:
		sess.mu.Lock()
		sess.row.JID = ""
		sess.mu.Unlock()
		_ = m.store.UpdateJID(m.rootCtx, sess.row.ID, "")
		m.emit(sess, "LoggedOut", "", map[string]any{})
	case *events.Disconnected:
		m.emit(sess, "Disconnected", "", map[string]any{})
	case *events.Message:
		data := map[string]any{
			"Info":    evt.Info,
			"Message": evt.Message,
		}
		if evt.Info.IsGroup {
			sess.mu.Lock()
			cli := sess.client
			sess.mu.Unlock()
			if cli != nil {
				if name := m.getGroupName(sess, cli, evt.Info.Chat); name != "" {
					data["groupData"] = map[string]any{"Name": name}
				}
			}
		}
		m.emit(sess, "Message", "", data)
	case *events.HistorySync:
		m.emit(sess, "HistorySync", "", map[string]any{
			"Data": evt.Data,
		})
	case *events.Receipt:
		state := ""
		switch evt.Type {
		case types.ReceiptTypeRead, types.ReceiptTypePlayed:
			state = "Read"
		case types.ReceiptTypeReadSelf, types.ReceiptTypePlayedSelf:
			state = "ReadSelf"
		case types.ReceiptTypeDelivered:
			state = "Delivered"
		default:
			return
		}
		ids := make([]string, len(evt.MessageIDs))
		for i, id := range evt.MessageIDs {
			ids[i] = string(id)
		}
		m.emit(sess, "Receipt", state, map[string]any{
			"Chat":       evt.Chat.String(),
			"MessageIDs": ids,
		})
	}
}
