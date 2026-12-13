// QuestDrop's HTTPS listener. Swift owns HTTP and all receiver state.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"time"
)

const handshakeTimeout = 15 * time.Second
const mediaWriteTimeout = 10 * time.Minute
const maxConnections = 96

func main() {
	if len(os.Args) != 3 {
		os.Exit(2)
	}
	address, socketPath := ":"+os.Args[1], os.Args[2]
	var certificate atomic.Pointer[tls.Certificate]
	var listener net.Listener
	config := &tls.Config{
		MinVersion: tls.VersionTLS12,
		NextProtos: []string{"http/1.1"},
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return certificate.Load(), nil
		},
	}

	// One JSON directory per line. Closing stdin also stops the listener when
	// the Mac app exits, even if it was unable to run its shutdown handler.
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		var directory string
		if json.Unmarshal(input.Bytes(), &directory) != nil || !filepath.IsAbs(directory) {
			report('I')
			continue
		}
		identity, err := loadCertificate(directory)
		if err != nil {
			report('I')
			continue
		}
		if listener == nil {
			listener, err = listenTCP(address)
			if err != nil {
				report('B')
				continue
			}
			certificate.Store(identity)
			go serve(listener, socketPath, config)
		} else {
			// Existing TLS connections can finish with their original identity.
			certificate.Store(identity)
		}
		report('R')
	}
}

func listenTCP(address string) (net.Listener, error) {
	for attempt := 0; ; attempt++ {
		listener, err := net.Listen("tcp", address)
		if !errors.Is(err, syscall.EADDRINUSE) || attempt == 5 {
			return listener, err
		}
		time.Sleep(time.Second)
	}
}

func report(status byte) {
	if _, err := os.Stdout.Write([]byte{status}); err != nil {
		os.Exit(1)
	}
}

func loadCertificate(directory string) (*tls.Certificate, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	// Keep the unencrypted key in process memory and the password out of argv.
	pem, err := exec.CommandContext(ctx, "/usr/bin/openssl", "pkcs12", "-nodes",
		"-in", filepath.Join(directory, "identity.p12"),
		"-passin", "file:"+filepath.Join(directory, "password")).Output()
	if err != nil {
		return nil, err
	}
	defer clear(pem)
	identity, err := tls.X509KeyPair(pem, pem)
	return &identity, err
}

func serve(listener net.Listener, socketPath string, config *tls.Config) {
	slots := make(chan struct{}, maxConnections)
	for {
		tcp, err := listener.Accept()
		if err != nil {
			os.Exit(1)
		}
		select {
		case slots <- struct{}{}:
			go func() {
				defer func() { <-slots }()
				relay(tcp, socketPath, config)
			}()
		default:
			tcp.Close()
		}
	}
}

func relay(tcp net.Conn, socketPath string, config *tls.Config) {
	client := tls.Server(tcp, config)
	defer client.Close()
	client.SetDeadline(time.Now().Add(handshakeTimeout))
	if client.Handshake() != nil {
		return
	}
	client.SetDeadline(time.Time{})

	backend, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: socketPath, Net: "unix"})
	if err != nil {
		return
	}
	defer backend.Close()
	// This private socket starts with exactly 16 bytes of the actual TCP peer
	// address, followed by the untouched HTTP request. No forwarded headers.
	if _, err := backend.Write(tcp.RemoteAddr().(*net.TCPAddr).IP.To16()); err != nil {
		return
	}
	go func() {
		io.Copy(backend, client)
		backend.CloseWrite()
	}()
	io.Copy(mediaWriter{client}, backend)
}

type mediaWriter struct{ client *tls.Conn }

func (w mediaWriter) Write(buffer []byte) (int, error) {
	if err := w.client.SetWriteDeadline(time.Now().Add(mediaWriteTimeout)); err != nil {
		return 0, err
	}
	return w.client.Write(buffer)
}
