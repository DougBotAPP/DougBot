package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"time"
)

// WebhookEnvelope matches what DougBot's `parseEvolutionEvent` reads.
type WebhookEnvelope struct {
	Event         string `json:"event"`
	State         string `json:"state,omitempty"`
	Data          any    `json:"data"`
	InstanceID    string `json:"instanceId"`
	InstanceToken string `json:"instanceToken"`
	InstanceName  string `json:"instanceName"`
}

type WebhookSender struct {
	client *http.Client
}

func newWebhookSender() *WebhookSender {
	return &WebhookSender{
		client: &http.Client{Timeout: 15 * time.Second},
	}
}

func (w *WebhookSender) Send(ctx context.Context, targetURL string, env WebhookEnvelope) {
	if targetURL == "" {
		return
	}
	body, err := json.Marshal(env)
	if err != nil {
		log.Printf("[whatsapp-local] marshal webhook %s for %s: %v", env.Event, env.InstanceID, err)
		return
	}
	go func() {
		// Brief retries cover server restarts on loopback without blocking whatsmeow's event loop.
		delays := []time.Duration{0, 500 * time.Millisecond, 2 * time.Second}
		for i, delay := range delays {
			if delay > 0 {
				select {
				case <-ctx.Done():
					return
				case <-time.After(delay):
				}
			}
			reqCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, bytes.NewReader(body))
			if err != nil {
				cancel()
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := w.client.Do(req)
			cancel()
			if err == nil {
				_ = resp.Body.Close()
				if resp.StatusCode >= 200 && resp.StatusCode < 300 {
					return
				}
				// A 4xx response means the server explicitly rejected the event; do not retry.
				if resp.StatusCode >= 400 && resp.StatusCode < 500 {
					return
				}
			}
			if i == len(delays)-1 && err != nil {
				log.Printf("[whatsapp-local] webhook %s for %s failed: %v", env.Event, env.InstanceID, err)
			}
		}
	}()
}
