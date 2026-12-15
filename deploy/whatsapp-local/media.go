package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
)

const (
	voiceWaveformBars = 64
	maxStickerBytes   = 10 << 20
)

// parseJID accepts a full JID (`...@s.whatsapp.net`, `...@g.us`, `...@lid`) or bare digits (`5511999999999`).
func parseJID(raw string) (types.JID, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return types.EmptyJID, errors.New("empty jid")
	}
	if strings.Contains(s, "@") {
		jid, err := types.ParseJID(s)
		if err != nil {
			return types.EmptyJID, err
		}
		return jid.ToNonAD(), nil
	}
	var digits strings.Builder
	for _, r := range s {
		if r >= '0' && r <= '9' {
			digits.WriteRune(r)
		}
	}
	if digits.Len() == 0 {
		return types.EmptyJID, fmt.Errorf("invalid phone number: %q", raw)
	}
	return types.NewJID(digits.String(), types.DefaultUserServer), nil
}

// convertAudioToOpus transcodes an uploaded audio recording to Ogg Opus when ffmpeg is available.
// When ffmpeg is absent, returns the original bytes and mimeType so audio still sends.
func convertAudioToOpus(ctx context.Context, audio []byte, origMime string) (outBytes []byte, mimeType string, seconds uint32, waveform []byte) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	if err != nil {
		return audio, fallbackMime(origMime, "audio/ogg; codecs=opus"), 0, nil
	}

	tctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()

	cmd := exec.CommandContext(
		tctx, ffmpeg,
		"-v", "error",
		"-i", "pipe:0",
		"-vn",
		"-c:a", "libopus",
		"-b:a", "32k",
		"-ar", "48000",
		"-ac", "1",
		"-f", "ogg",
		"pipe:1",
	)
	cmd.Stdin = bytes.NewReader(audio)
	var converted bytes.Buffer
	cmd.Stdout = &converted
	if err := cmd.Run(); err != nil || converted.Len() == 0 {
		return audio, fallbackMime(origMime, "audio/ogg; codecs=opus"), probeDuration(ctx, audio), voiceWaveform(ctx, ffmpeg, audio)
	}
	opus := converted.Bytes()
	return opus, "audio/ogg; codecs=opus", probeDuration(ctx, opus), voiceWaveform(ctx, ffmpeg, opus)
}

func probeDuration(ctx context.Context, audio []byte) uint32 {
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		return 0
	}
	tctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(
		tctx, ffprobe,
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=noprint_wrappers=1:nokey=1",
		"-i", "pipe:0",
	)
	cmd.Stdin = bytes.NewReader(audio)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return 0
	}
	secs, err := strconv.ParseFloat(strings.TrimSpace(out.String()), 64)
	if err != nil || math.IsNaN(secs) || secs <= 0 {
		return 0
	}
	return uint32(math.Round(secs))
}

// voiceWaveform measures a voice note the way WhatsApp's apps do: 64 bars, each 0 to 100, from the recording's loudness.
func voiceWaveform(ctx context.Context, ffmpeg string, audio []byte) []byte {
	tctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(tctx, ffmpeg, "-v", "error", "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1")
	cmd.Stdin = bytes.NewReader(audio)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return nil
	}
	return waveformFromPCM(out.Bytes(), voiceWaveformBars)
}

func waveformFromPCM(pcm []byte, bars int) []byte {
	samples := len(pcm) / 2
	if samples == 0 || bars <= 0 {
		return nil
	}
	rms := make([]float64, bars)
	peak := 0.0
	for bar := 0; bar < bars; bar++ {
		start := min(samples-1, bar*samples/bars)
		end := max(start+1, min(samples, (bar+1)*samples/bars))
		sum := 0.0
		for i := start; i < end; i++ {
			sample := float64(int16(uint16(pcm[2*i])|uint16(pcm[2*i+1])<<8)) / 32768
			sum += sample * sample
		}
		rms[bar] = math.Sqrt(sum / float64(end-start))
		peak = max(peak, rms[bar])
	}
	wave := make([]byte, bars)
	if peak < 1e-4 {
		return wave
	}
	for i, level := range rms {
		wave[i] = byte(min(100, max(0, math.Round(math.Pow(level/peak, 0.75)*100))))
	}
	return wave
}

func fallbackMime(mimeType, def string) string {
	m := strings.TrimSpace(mimeType)
	if m == "" {
		return def
	}
	return m
}

func fetchStickerBytes(ctx context.Context, rawURL string) ([]byte, string, error) {
	tctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(tctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, "", err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", fmt.Errorf("sticker fetch HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxStickerBytes+1))
	if err != nil {
		return nil, "", err
	}
	if len(data) > maxStickerBytes {
		return nil, "", errors.New("sticker exceeds 10 MB")
	}
	mimeType := strings.Split(resp.Header.Get("Content-Type"), ";")[0]
	if mimeType == "" {
		mimeType = "image/webp"
	}
	return data, mimeType, nil
}

// decodeDownloadable extracts the downloadable sub-message and its MIME type from a serialized waE2E.Message JSON object.
func decodeDownloadable(raw json.RawMessage) (whatsmeow.DownloadableMessage, string, error) {
	var msg waE2E.Message
	if err := json.Unmarshal(raw, &msg); err != nil {
		return nil, "", fmt.Errorf("decode message: %w", err)
	}
	switch {
	case msg.ImageMessage != nil:
		return msg.ImageMessage, fallbackMime(msg.ImageMessage.GetMimetype(), "image/jpeg"), nil
	case msg.VideoMessage != nil:
		return msg.VideoMessage, fallbackMime(msg.VideoMessage.GetMimetype(), "video/mp4"), nil
	case msg.AudioMessage != nil:
		return msg.AudioMessage, fallbackMime(msg.AudioMessage.GetMimetype(), "audio/ogg"), nil
	case msg.DocumentMessage != nil:
		return msg.DocumentMessage, fallbackMime(msg.DocumentMessage.GetMimetype(), "application/octet-stream"), nil
	case msg.StickerMessage != nil:
		return msg.StickerMessage, fallbackMime(msg.StickerMessage.GetMimetype(), "image/webp"), nil
	default:
		return nil, "", errors.New("message contains no downloadable media")
	}
}

func toDataURL(mimeType string, data []byte) string {
	return "data:" + fallbackMime(mimeType, "application/octet-stream") + ";base64," + base64.StdEncoding.EncodeToString(data)
}
