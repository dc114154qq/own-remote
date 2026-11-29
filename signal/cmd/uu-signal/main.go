package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "invite", "revoke", "devices":
			return admin(args[0], args[1:])
		}
	}

	flags := flag.NewFlagSet("uu-signal", flag.ContinueOnError)
	listen := flags.String("listen", ":9443", "TCP bind address")
	path := flags.String("db", "signal.sqlite", "SQLite database")
	certPath := flags.String("tls-cert", "", "TLS certificate chain file")
	keyPath := flags.String("tls-key", "", "TLS private key file")
	turnHost := flags.String("turn-host", "", "public TURN DNS hostname")
	turnSecretFile := flags.String("turn-secret-file", "", "file containing coturn shared secret")
	devHTTP := flags.Bool("dev-http", false, "serve plain HTTP on loopback for local tests")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional argument")
	}
	if *devHTTP {
		host, _, err := net.SplitHostPort(*listen)
		if err != nil || !net.ParseIP(host).IsLoopback() {
			return errors.New("-dev-http requires an explicit loopback IP in -listen")
		}
	}
	if (*turnHost == "") != (*turnSecretFile == "") || strings.ContainsAny(*turnHost, ":/ \t\r\n") {
		return errors.New("set both -turn-host and -turn-secret-file")
	}
	var turnSecret string
	if *turnSecretFile != "" {
		secret, err := os.ReadFile(*turnSecretFile)
		if err != nil {
			return err
		}
		turnSecret = strings.TrimSpace(string(secret))
		if len(turnSecret) < 32 || strings.ContainsAny(turnSecret, " \t\r\n") {
			return errors.New("TURN secret must have at least 32 non-whitespace characters")
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := openStore(*path)
	if err != nil {
		return err
	}
	defer db.Close()
	broker := newBroker(ctx, db, *turnHost, turnSecret)

	var activeCert atomic.Pointer[tls.Certificate]
	loadCertificate := func() error {
		certificate, err := tls.LoadX509KeyPair(*certPath, *keyPath)
		if err != nil {
			return err
		}
		now := time.Now()
		if certificate.Leaf == nil || now.Before(certificate.Leaf.NotBefore) || !now.Before(certificate.Leaf.NotAfter) {
			return errors.New("TLS certificate is outside its validity period")
		}
		activeCert.Store(&certificate)
		return nil
	}
	if !*devHTTP {
		if err := loadCertificate(); err != nil {
			return fmt.Errorf("load TLS certificate: %w", err)
		}
		hup := make(chan os.Signal, 1)
		signal.Notify(hup, syscall.SIGHUP)
		defer signal.Stop(hup)
		go func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-hup:
					if err := loadCertificate(); err != nil {
						log.Printf("TLS certificate reload failed: %v", err)
					}
				}
			}
		}()
	}
	srv := &http.Server{
		Addr:              *listen,
		Handler:           broker.routes(),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8192,
		TLSConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
				return activeCert.Load(), nil
			},
		},
	}
	go broker.maintain()
	go func() {
		<-ctx.Done()
		timeout, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(timeout)
	}()
	if *devHTTP {
		err = srv.ListenAndServe()
	} else {
		err = srv.ListenAndServeTLS("", "")
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func admin(command string, args []string) error {
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	path := flags.String("db", "signal.sqlite", "SQLite database")
	var ttl *time.Duration
	var id *string
	if command == "invite" {
		ttl = flags.Duration("ttl", 15*time.Minute, "one-time token validity (1m to 24h)")
	}
	if command == "revoke" {
		id = flags.String("id", "", "enrolled device ID")
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional argument")
	}
	db, err := openStore(*path)
	if err != nil {
		return err
	}
	defer db.Close()
	switch command {
	case "invite":
		if *ttl < time.Minute || *ttl > 24*time.Hour {
			return errors.New("invite TTL must be from 1m to 24h")
		}
		token, err := createInvite(db, *ttl)
		if err == nil {
			fmt.Println(token)
		}
		return err
	case "revoke":
		if _, ok := decodeToken(*id, 32); !ok {
			return errors.New("invalid device ID")
		}
		return revoke(db, *id)
	default:
		items, err := devices(context.Background(), db)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(items)
	}
}
