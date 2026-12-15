package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	waStore "go.mau.fi/whatsmeow/store"
	waLog "go.mau.fi/whatsmeow/util/log"
)

var version = "0.1.0"

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	for _, arg := range os.Args[1:] {
		if arg == "--version" || arg == "-v" || arg == "version" {
			fmt.Printf("dougbot-whatsapp %s\n", version)
			return
		}
	}

	host := envOr("HOST", "127.0.0.1")
	port := envOr("PORT", "8080")
	globalKey := strings.TrimSpace(os.Getenv("GLOBAL_API_KEY"))
	if globalKey == "" {
		log.Fatal("GLOBAL_API_KEY is required")
	}
	dataDir := envOr("DATA_DIR", filepath.Join(".", "whatsapp-data"))
	osName := envOr("OS_NAME", "DougBot")
	waStore.SetOSInfo(osName, [3]uint32{1, 0, 0})

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	waLogger := waLog.Stdout("whatsmeow", envOr("WA_LOG_LEVEL", "WARN"), false)
	st, err := openStore(ctx, dataDir, waLogger)
	if err != nil {
		log.Fatalf("open whatsapp store: %v", err)
	}

	manager := newManager(ctx, st, newWebhookSender(), waLogger)
	defer manager.Close()

	if strings.ToLower(envOr("CONNECT_ON_STARTUP", "true")) != "false" {
		go manager.ReconnectAll(ctx)
	}

	addr := net.JoinHostPort(host, port)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		log.Fatalf("listen %s: %v", addr, err)
	}

	httpServer := &http.Server{
		Handler:           newHTTPHandler(manager, globalKey, version),
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutCtx)
	}()

	log.Printf("[whatsapp-local] listening on http://%s (data=%s)", ln.Addr().String(), dataDir)
	if err := httpServer.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("serve: %v", err)
	}
}
