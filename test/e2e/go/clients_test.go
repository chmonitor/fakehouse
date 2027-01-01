// Drives fakehouse with clickhouse-go over HTTP. Read-only, so it is safe against the live deployment.
// compress=1 is framed as NONE blocks, which this client accepts for both LZ4 and ZSTD.
package e2e

import (
	"context"
	"crypto/tls"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/shopspring/decimal"
)

// clickhouse.Open is native-only; the HTTP protocol is reached through database/sql.
func open(t *testing.T, mutate func(*clickhouse.Options)) *sql.DB {
	t.Helper()
	raw := os.Getenv("FAKEHOUSE_URL")
	if raw == "" {
		t.Skip("FAKEHOUSE_URL not set")
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	port := u.Port()
	if port == "" {
		port = "80"
		if u.Scheme == "https" {
			port = "443"
		}
	}
	opts := &clickhouse.Options{
		Addr:     []string{u.Hostname() + ":" + port},
		Protocol: clickhouse.HTTP,
		Auth:     clickhouse.Auth{Database: "default", Username: "default"},
	}
	if u.Scheme == "https" {
		opts.TLS = &tls.Config{}
	}
	if mutate != nil {
		mutate(opts)
	}
	conn := clickhouse.OpenDB(opts)
	t.Cleanup(func() { conn.Close() })
	return conn
}

func ctx(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	return c
}

func TestPing(t *testing.T) {
	if err := open(t, nil).PingContext(ctx(t)); err != nil {
		t.Fatal(err)
	}
}

func TestVersion(t *testing.T) {
	var s string
	if err := open(t, nil).QueryRowContext(ctx(t), "SELECT version()").Scan(&s); err != nil || len(strings.Split(s, ".")) != 4 {
		t.Fatalf("version(): %q %v", s, err)
	}
}

func TestTypedSelect(t *testing.T) {
	var (
		u  uint64
		s  string
		a  []uint8
		dt time.Time
		n  *int32
		d  decimal.Decimal
	)
	// A wrong type name in the response meta fails the Scan, so this guards typed decoding.
	row := open(t, nil).QueryRowContext(ctx(t), "SELECT toUInt64(18446744073709551615), 'héllo', [1, 2, 3], "+
		"toDateTime('2024-01-02 03:04:05', 'UTC'), CAST(NULL AS Nullable(Int32)), toDecimal64(1.25, 2)")
	if err := row.Scan(&u, &s, &a, &dt, &n, &d); err != nil {
		t.Fatal(err)
	}
	if u != 18446744073709551615 || s != "héllo" || len(a) != 3 || a[2] != 3 || n != nil {
		t.Fatalf("got %v %v %v %v", u, s, a, n)
	}
	if !dt.UTC().Equal(time.Date(2024, 1, 2, 3, 4, 5, 0, time.UTC)) {
		t.Fatalf("datetime %v", dt)
	}
	if d.String() != "1.25" {
		t.Fatalf("decimal %v", d)
	}
}

func TestQueryParameter(t *testing.T) {
	var y uint64
	err := open(t, nil).QueryRowContext(ctx(t), "SELECT {x:UInt32} + 1", sql.Named("x", "41")).Scan(&y)
	if err != nil || y != 42 {
		t.Fatalf("y=%d err=%v", y, err)
	}
}

func TestInstanceAddressing(t *testing.T) {
	var h0, h1 string
	if err := open(t, nil).QueryRowContext(ctx(t), "SELECT hostName()").Scan(&h0); err != nil {
		t.Fatal(err)
	}
	c1 := open(t, func(o *clickhouse.Options) { o.Auth.Database = "i/1" })
	if err := c1.QueryRowContext(ctx(t), "SELECT hostName()").Scan(&h1); err != nil {
		t.Fatal(err)
	}
	// Different hosts are what let a dashboard show a multi-node cluster.
	if h0 == h1 {
		t.Fatalf("instance 1 answered as the default host %q", h0)
	}
}

func TestUnknownTableCode60(t *testing.T) {
	rows, err := open(t, nil).QueryContext(ctx(t), "SELECT * FROM default.no_such_table_e2e")
	if err == nil {
		rows.Close()
		t.Fatal("expected an error")
	}
	// The HTTP transport surfaces the server text as a plain error, so the code is read from it.
	if !strings.Contains(err.Error(), "Code: 60.") {
		t.Fatalf("want code 60, got %v", err)
	}
}

func TestClusterTopology(t *testing.T) {
	conn := open(t, nil)
	var n uint64
	if err := conn.QueryRowContext(ctx(t), "SELECT count() FROM system.clusters WHERE cluster = 'default'").Scan(&n); err != nil || n != 16 {
		t.Fatalf("clusters n=%d err=%v", n, err)
	}
	var leaders, total uint64
	if err := conn.QueryRowContext(ctx(t), "SELECT countIf(is_leader = 1), count() FROM system.zookeeper_info").Scan(&leaders, &total); err != nil {
		t.Fatal(err)
	}
	if leaders != 1 || total != 3 {
		t.Fatalf("zookeeper leaders=%d total=%d", leaders, total)
	}
}

func TestBlockCompression(t *testing.T) {
	cases := []struct {
		name   string
		method clickhouse.CompressionMethod
	}{
		{"lz4", clickhouse.CompressionLZ4},
		{"zstd", clickhouse.CompressionZSTD},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			conn := open(t, func(o *clickhouse.Options) {
				o.Compression = &clickhouse.Compression{Method: tc.method}
			})
			var n uint64
			if err := conn.QueryRowContext(ctx(t), "SELECT count() FROM numbers(1000)").Scan(&n); err != nil || n != 1000 {
				t.Fatalf("%s n=%d err=%v", tc.name, n, err)
			}
		})
	}
}

func TestGzip(t *testing.T) {
	conn := open(t, func(o *clickhouse.Options) {
		o.Compression = &clickhouse.Compression{Method: clickhouse.CompressionGZIP}
	})
	rows, err := conn.QueryContext(ctx(t), "SELECT number FROM numbers(1000)")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	count, last := 0, uint64(0)
	for rows.Next() {
		if err := rows.Scan(&last); err != nil {
			t.Fatal(err)
		}
		count++
	}
	if count != 1000 || last != 999 {
		t.Fatalf("count=%d last=%d", count, last)
	}
}
