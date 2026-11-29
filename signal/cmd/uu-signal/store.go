package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	_ "modernc.org/sqlite"
)

var encoding = base64.RawURLEncoding.Strict()
var errEnrollment = errors.New("invalid or consumed enrollment")

type device struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Online bool   `json:"online"`
}

func randomToken(size int) (string, error) {
	data := make([]byte, size)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return encoding.EncodeToString(data), nil
}

func decodeToken(value string, size int) ([]byte, bool) {
	if len(value) != encoding.EncodedLen(size) {
		return nil, false
	}
	data, err := encoding.DecodeString(value)
	return data, err == nil && len(data) == size && encoding.EncodeToString(data) == value
}

func openStore(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	_, err = db.Exec(`
PRAGMA busy_timeout=5000;
PRAGMA journal_mode=WAL;
PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER
);
CREATE TABLE IF NOT EXISTS invitations (
    digest BLOB PRIMARY KEY, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    at INTEGER NOT NULL, event TEXT NOT NULL, device TEXT, peer TEXT
);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
`)
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func createInvite(db *sql.DB, ttl time.Duration) (string, error) {
	token, err := randomToken(32)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(token))
	_, err = db.Exec(`INSERT INTO invitations(digest,expires) VALUES(?,?)`, digest[:], time.Now().Add(ttl).Unix())
	return token, err
}

func enroll(ctx context.Context, db *sql.DB, id, name, token string) error {
	digest := sha256.Sum256([]byte(token))
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().Unix()
	removed, err := tx.ExecContext(ctx, `DELETE FROM invitations WHERE digest=? AND expires>?`, digest[:], now)
	if err != nil {
		return err
	}
	if count, err := removed.RowsAffected(); err != nil || count != 1 {
		return errEnrollment
	}
	added, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO devices(id,name,created) VALUES(?,?,?)`, id, name, now)
	if err != nil {
		return err
	}
	if count, err := added.RowsAffected(); err != nil || count != 1 {
		return errEnrollment
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO audit(at,event,device) VALUES(?,'enrolled',?)`, now, id); err != nil {
		return err
	}
	return tx.Commit()
}

func revoke(db *sql.DB, id string) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().Unix()
	result, err := tx.Exec(`UPDATE devices SET revoked=? WHERE id=? AND revoked IS NULL`, now, id)
	if err != nil {
		return err
	}
	if count, _ := result.RowsAffected(); count != 1 {
		return fmt.Errorf("active device not found")
	}
	if _, err := tx.Exec(`INSERT INTO audit(at,event,device) VALUES(?,'revoked',?)`, now, id); err != nil {
		return err
	}
	return tx.Commit()
}

func registered(ctx context.Context, db *sql.DB, id string) (bool, error) {
	var active bool
	err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM devices WHERE id=? AND revoked IS NULL)`, id).Scan(&active)
	return active, err
}

func devices(ctx context.Context, db *sql.DB) ([]device, error) {
	rows, err := db.QueryContext(ctx, `SELECT id,name FROM devices WHERE revoked IS NULL ORDER BY name,id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := make([]device, 0)
	for rows.Next() {
		var item device
		if err := rows.Scan(&item.ID, &item.Name); err != nil {
			return nil, err
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func prune(ctx context.Context, db *sql.DB) {
	now := time.Now()
	_, _ = db.ExecContext(ctx, `DELETE FROM invitations WHERE expires<=?`, now.Unix())
	_, _ = db.ExecContext(ctx, `DELETE FROM audit WHERE at<? OR rowid<(SELECT COALESCE(MAX(rowid),0)-10000 FROM audit)`, now.AddDate(0, 0, -30).Unix())
}
