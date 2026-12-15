package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"go.mau.fi/whatsmeow/store/sqlstore"
	waLog "go.mau.fi/whatsmeow/util/log"
	_ "modernc.org/sqlite"
)

// InstanceRow is one WhatsApp number's saved state in the local gateway's SQLite database.
type InstanceRow struct {
	ID         string
	Name       string
	Token      string
	JID        string
	WebhookURL string
	CreatedAt  time.Time
}

// Store holds both the gateway's own instance table and whatsmeow's signal/session tables in one SQLite file.
type Store struct {
	db        *sql.DB
	container *sqlstore.Container
}

func openStore(ctx context.Context, dataDir string, logger waLog.Logger) (*Store, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	dbPath := filepath.Join(dataDir, "whatsapp.db")
	dsn := fmt.Sprintf("file:%s?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)", filepath.ToSlash(dbPath))
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	// One connection keeps SQLite writes serialized inside the process so concurrent webhook/session writes never hit SQLITE_BUSY.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}

	container := sqlstore.NewWithDB(db, "sqlite3", logger)
	if err := container.Upgrade(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("upgrade whatsmeow schema: %w", err)
	}

	_, err = db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS dougbot_whatsapp_instances (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			token TEXT NOT NULL UNIQUE,
			jid TEXT NOT NULL DEFAULT '',
			webhook_url TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		)
	`)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("create instances table: %w", err)
	}

	return &Store{db: db, container: container}, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) CreateInstance(ctx context.Context, row InstanceRow) error {
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO dougbot_whatsapp_instances (id, name, token, jid, webhook_url, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		row.ID, row.Name, row.Token, row.JID, row.WebhookURL, row.CreatedAt.UTC().Format(time.RFC3339Nano),
	)
	return err
}

func (s *Store) DeleteInstance(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM dougbot_whatsapp_instances WHERE id = ?`, id)
	return err
}

func (s *Store) UpdateWebhook(ctx context.Context, id, webhookURL string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE dougbot_whatsapp_instances SET webhook_url = ? WHERE id = ?`, webhookURL, id)
	return err
}

func (s *Store) UpdateJID(ctx context.Context, id, jid string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE dougbot_whatsapp_instances SET jid = ? WHERE id = ?`, jid, id)
	return err
}

func (s *Store) GetByToken(ctx context.Context, token string) (*InstanceRow, error) {
	return s.scanOne(s.db.QueryRowContext(
		ctx,
		`SELECT id, name, token, jid, webhook_url, created_at FROM dougbot_whatsapp_instances WHERE token = ?`,
		token,
	))
}

func (s *Store) GetByID(ctx context.Context, id string) (*InstanceRow, error) {
	return s.scanOne(s.db.QueryRowContext(
		ctx,
		`SELECT id, name, token, jid, webhook_url, created_at FROM dougbot_whatsapp_instances WHERE id = ?`,
		id,
	))
}

func (s *Store) ListInstances(ctx context.Context) ([]InstanceRow, error) {
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT id, name, token, jid, webhook_url, created_at FROM dougbot_whatsapp_instances ORDER BY created_at ASC`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var list []InstanceRow
	for rows.Next() {
		var r InstanceRow
		var created string
		if err := rows.Scan(&r.ID, &r.Name, &r.Token, &r.JID, &r.WebhookURL, &created); err != nil {
			return nil, err
		}
		r.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
		list = append(list, r)
	}
	return list, rows.Err()
}

func (s *Store) scanOne(row *sql.Row) (*InstanceRow, error) {
	var r InstanceRow
	var created string
	err := row.Scan(&r.ID, &r.Name, &r.Token, &r.JID, &r.WebhookURL, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r.CreatedAt, _ = time.Parse(time.RFC3339Nano, created)
	return &r, nil
}
