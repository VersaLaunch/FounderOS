package handlers

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/rhl/businessos-backend/internal/middleware"
	"github.com/rhl/businessos-backend/internal/services"
)

// TestNotificationStreamEndsWhenBroadcasterDropsClient: the broadcaster closes
// the channel of a client it drops (idle for inactiveTimeout, or too slow).
// A receive from a closed channel never blocks, so a handler that keeps
// selecting on it writes empty events as fast as it can: one core per open
// stream on the server and a flood for the page reading it. The stream must
// end instead; the client reconnects.
func TestNotificationStreamEndsWhenBroadcasterDropsClient(t *testing.T) {
	gin.SetMode(gin.TestMode)
	// Cleanup every 20 ms; a client with no event for 50 ms is dropped.
	b := services.NewSSEBroadcasterWithConfig(10*time.Millisecond, 3, 20*time.Millisecond, 50*time.Millisecond)
	defer b.Close()
	h := NewNotificationHandler(services.NewNotificationService(nil, b))

	r := gin.New()
	r.GET("/stream", func(c *gin.Context) {
		c.Set(middleware.UserContextKey, &middleware.BetterAuthUser{ID: "user-1"})
		h.Stream(c)
	})
	srv := httptest.NewServer(r)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("stream answered %d", res.StatusCode)
	}

	// The whole stream is one "connected" event (well under 1 KiB). Reading is
	// capped, so a flooding handler fails here instead of filling memory.
	const flood = 1 << 20
	read := make(chan int64, 1)
	go func() {
		n, _ := io.Copy(io.Discard, io.LimitReader(res.Body, flood))
		read <- n
	}()
	select {
	case n := <-read:
		if n >= flood {
			t.Fatalf("the stream wrote %d bytes after its client was dropped: the handler is spinning on a closed channel", n)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the stream stayed open after the broadcaster dropped its client")
	}
	if n := b.ClientCount(); n != 0 {
		t.Fatalf("%d clients still subscribed after the stream ended", n)
	}
}
