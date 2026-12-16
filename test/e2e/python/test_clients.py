"""Drives fakehouse with clickhouse-connect. Read-only, so it is safe against the live deployment."""

import os
from urllib.parse import urlparse

import clickhouse_connect
import pytest
from clickhouse_connect.driver.exceptions import DatabaseError

URL = os.environ.get("FAKEHOUSE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="FAKEHOUSE_URL not set")


def connect(**kw):
    u = urlparse(URL)
    secure = u.scheme == "https"
    return clickhouse_connect.get_client(
        host=u.hostname,
        port=u.port or (443 if secure else 80),
        interface="https" if secure else "http",
        username="default",
        password="",
        **kw,
    )


@pytest.fixture(scope="module")
def client():
    c = connect()
    yield c
    c.close()


def test_ping(client):
    # get_client already runs a handshake query; ping is the health probe chmonitor-style tools use.
    assert client.ping() is True


def test_version(client):
    v = client.command("SELECT version()")
    assert len(str(v).split(".")) == 4


def test_typed_select_native(client):
    # The default path is the Native format, so this checks binary type decoding.
    r = client.query(
        "SELECT toUInt64(18446744073709551615) AS u, 'héllo' AS s, [1, 2, 3] AS a, "
        "toDateTime('2024-01-02 03:04:05', 'UTC') AS dt, CAST(NULL AS Nullable(Int32)) AS n, "
        "toDecimal64(1.25, 2) AS d"
    )
    u, s, a, dt, n, d = r.first_row
    assert u == 18446744073709551615
    assert s == "héllo"
    assert list(a) == [1, 2, 3]
    assert (dt.year, dt.month, dt.day, dt.hour, dt.minute, dt.second) == (2024, 1, 2, 3, 4, 5)
    assert n is None
    assert str(d) == "1.25"
    assert r.column_types[3].name.startswith("DateTime")
    assert r.column_types[4].name == "Nullable(Int32)"


def test_query_parameter(client):
    r = client.query("SELECT {x:UInt32} + 1", parameters={"x": 41})
    assert r.first_row[0] == 42


def test_instance_addressing_by_database():
    c0, c1 = connect(), connect(database="i/1")
    try:
        # Different hosts are what let a dashboard show a multi-node cluster.
        assert c0.command("SELECT hostName()") != c1.command("SELECT hostName()")
    finally:
        c0.close()
        c1.close()


def test_unknown_table_code_60(client):
    with pytest.raises(DatabaseError) as e:
        client.query("SELECT * FROM default.no_such_table_e2e")
    assert "Code: 60" in str(e.value)


def test_cluster_topology(client):
    assert client.command("SELECT count() FROM system.clusters WHERE cluster = 'default'") == 16
    leaders, total = client.query("SELECT countIf(is_leader = 1), count() FROM system.zookeeper_info").first_row
    assert (leaders, total) == (1, 3)


def test_gzip_compression():
    c = connect(compress="gzip")
    try:
        r = c.query("SELECT number FROM numbers(1000)")
        assert r.row_count == 1000
        assert r.result_rows[999][0] == 999
    finally:
        c.close()


def test_query_df(client):
    df = client.query_df("SELECT number AS n, toString(number) AS s FROM numbers(5)")
    assert list(df.columns) == ["n", "s"]
    assert df["n"].tolist() == [0, 1, 2, 3, 4]
    assert df["s"].tolist() == ["0", "1", "2", "3", "4"]


def test_query_np(client):
    arr = client.query_np("SELECT number FROM numbers(5)")
    assert arr.shape[0] == 5
    assert int(arr.sum()) == 10


def test_rowbinary_path(client):
    # raw_query exposes the server's RowBinary bytes: UInt8 1, then String 'ab' (length-prefixed).
    raw = client.raw_query("SELECT toUInt8(1), 'ab'", fmt="RowBinary")
    assert raw == b"\x01\x02ab"
