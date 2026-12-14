#!/usr/bin/env python3
"""Prove an RBE frontend is safe BEFORE its port is publicly reachable.

`docs/build-system/RBE-SETUP.md` §5 calls the gap between "gRPC port reachable"
and "client certificate verified enforcing" a remote-code-execution surface:
anyone who can write to an unauthenticated CAS can place a poisoned action
result and have it executed. The window is meant to be zero, and "we configured
mTLS" is not evidence that mTLS is enforcing.

WHY THIS SPEAKS gRPC AND NOT JUST TLS
-------------------------------------
Buildbarn checks the client certificate in a gRPC interceptor, not in the TLS
stack. The handshake COMPLETES for an anonymous client and every subsequent RPC
comes back `Unauthenticated`. A TLS-only probe therefore reads a correctly
locked-down server as wide open, which is a false alarm on the one check that
exists to prevent an RCE surface — and against a server that gates at the TLS
layer instead, a TLS-only probe passes without ever proving an RPC is refused.
So the safety property is tested where it is actually enforced: by issuing a
real `Capabilities/GetCapabilities` and requiring it to return no message.

  1. anonymous GetCapabilities is REJECTED      <- the safety property
  2. authenticated GetCapabilities SUCCEEDS     <- the credential works
  3. ALPN negotiates h2                         <- gRPC needs HTTP/2 end to end
  4. the decoded capabilities are reported      <- evidence, not just green

Run it from somewhere that can reach the frontend while the port is still
firewalled to that source; `--connect-to` lets that be the VM's internal address
while still presenting the public name in SNI, so the probe works before DNS or
DNAT is live. Only open the port publicly once this exits 0.

    rbe-preflight.py --endpoint <rbe-host>:8980 \
        --instance <instance> --cert client.crt --key client.key [--ca issuing_ca.pem]

No third-party modules: it runs on a bare runner host, and a preflight that needs
`pip install` first is a preflight that gets skipped.

Exit codes: 0 all good · 1 a check failed · 2 usage error.
"""

import argparse
import socket
import ssl
import struct
import sys

OK, BAD, WARN = "  ok  ", " FAIL ", " warn "

PREFACE = b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"
DATA, HEADERS, RST_STREAM, SETTINGS, PING, GOAWAY, WINDOW_UPDATE = 0, 1, 3, 4, 6, 7, 8
END_STREAM, ACK, END_HEADERS = 0x1, 0x1, 0x4

CAPABILITIES_PATH = b"/build.bazel.remote.execution.v2.Capabilities/GetCapabilities"

# REAPI DigestFunction.Value and Compressor.Value. Only used to render the
# server's answer in human terms; an unknown number is printed as-is.
DIGESTS = {
    0: "UNKNOWN", 1: "SHA256", 2: "SHA1", 3: "MD5", 4: "VSO", 5: "SHA384",
    6: "SHA512", 7: "MURMUR3", 8: "SHA256TREE", 9: "BLAKE3", 10: "BLAKE3ZCC",
}
COMPRESSORS = {0: "IDENTITY", 1: "ZSTD", 2: "DEFLATE", 3: "BROTLI"}


# ── HPACK (encode only) ──────────────────────────────────────────────────
# Every header goes out as "literal without indexing, new name", uncompressed.
# That is the least-clever encoding HPACK permits and every server must accept
# it, which is the point: no dynamic table to keep in sync, no Huffman table to
# transcribe. Decoding the RESPONSE headers would need Huffman, so this probe
# deliberately never reads them — see _rpc().


def _hpack_int(value, prefix_bits):
    limit = (1 << prefix_bits) - 1
    if value < limit:
        return bytes([value])
    out = bytearray([limit])
    value -= limit
    while value >= 128:
        out.append((value % 128) + 128)
        value //= 128
    out.append(value)
    return bytes(out)


def _hpack_str(raw):
    return _hpack_int(len(raw), 7) + raw


def _hpack_header(name, value):
    return b"\x00" + _hpack_str(name) + _hpack_str(value)


# ── HTTP/2 framing ───────────────────────────────────────────────────────


def _frame(ftype, flags, stream_id, payload=b""):
    return (
        len(payload).to_bytes(3, "big")
        + bytes([ftype, flags])
        + struct.pack(">I", stream_id)
        + payload
    )


def _read_exact(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


def _read_frame(sock):
    head = _read_exact(sock, 9)
    if head is None:
        return None
    length = int.from_bytes(head[0:3], "big")
    stream = int.from_bytes(head[5:9], "big") & 0x7FFFFFFF
    payload = _read_exact(sock, length) if length else b""
    if payload is None:
        return None
    return head[3], head[4], stream, payload


# ── protobuf (parse only) ────────────────────────────────────────────────


def _varint(buf, i):
    val = shift = 0
    while i < len(buf):
        byte = buf[i]
        i += 1
        val |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return val, i
        shift += 7
    raise ValueError("truncated varint")


def _fields(buf):
    """Yield (field_number, wire_type, value) for one protobuf message."""
    i = 0
    while i < len(buf):
        key, i = _varint(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            val, i = _varint(buf, i)
        elif wire == 2:
            ln, i = _varint(buf, i)
            val, i = buf[i : i + ln], i + ln
        elif wire == 5:
            val, i = buf[i : i + 4], i + 4
        elif wire == 1:
            val, i = buf[i : i + 8], i + 8
        else:
            return
        yield field, wire, val


def _repeated_enum(wire, val, into):
    """Enums are packed or unpacked depending on the encoder; accept both."""
    if wire == 0:
        into.append(val)
    elif wire == 2:
        i = 0
        while i < len(val):
            item, i = _varint(val, i)
            into.append(item)


def _semver(buf):
    parts = {1: 0, 2: 0, 3: 0}
    for field, wire, val in _fields(buf):
        if field in parts and wire == 0:
            parts[field] = val
    return f"v{parts[1]}.{parts[2]}"


def parse_capabilities(msg):
    """Decode the bits of ServerCapabilities worth asserting on."""
    out = {
        "digests": [], "compressors": [], "ac_update": None,
        "max_batch": None, "exec_enabled": None, "low": None, "high": None,
    }
    for field, wire, val in _fields(msg):
        if field == 1 and wire == 2:  # cache_capabilities
            for f2, w2, v2 in _fields(val):
                if f2 == 1:
                    _repeated_enum(w2, v2, out["digests"])
                elif f2 == 2 and w2 == 2:  # action_cache_update_capabilities
                    out["ac_update"] = any(
                        f3 == 1 and v3 for f3, _, v3 in _fields(v2)
                    )
                elif f2 == 4 and w2 == 0:
                    out["max_batch"] = v2
                elif f2 == 6:
                    _repeated_enum(w2, v2, out["compressors"])
        elif field == 2 and wire == 2:  # execution_capabilities
            for f2, w2, v2 in _fields(val):
                if f2 == 2 and w2 == 0:
                    out["exec_enabled"] = bool(v2)
        elif field == 4 and wire == 2:
            out["low"] = _semver(val)
        elif field == 5 and wire == 2:
            out["high"] = _semver(val)
    return out


# ── the RPC ──────────────────────────────────────────────────────────────


def _rpc(host, port, ctx, instance, connect_to, timeout):
    """Issue GetCapabilities and classify the outcome.

    Returns (kind, detail, alpn, message) where kind is one of:

      "ok"          the RPC returned a response message
      "rejected"    TLS came up but the RPC produced no message — this is what
                    a gRPC-layer auth failure looks like: a trailers-only
                    response carrying grpc-status, and NO data frame
      "refused"     the SERVER rejected the TLS handshake (a server that gates
                    at the TLS layer instead; still evidence of enforcement)
      "unreachable" we never got far enough to learn anything

    Splitting "rejected"/"refused" from "unreachable" is the whole point.
    Collapsing them makes an unreachable port look like a secured one, which
    is a false pass on the check that exists to prevent an RCE surface.

    The response HEADERS are deliberately not decoded: HPACK would need a
    Huffman table to read grpc-status, and the presence or absence of a DATA
    frame answers the same question without one. gRPC guarantees a successful
    call carries a length-prefixed message and an errored call does not.
    """
    dial_host, dial_port = connect_to or (host, port)
    try:
        raw = socket.create_connection((dial_host, dial_port), timeout=timeout)
    except (socket.timeout, TimeoutError):
        return "unreachable", "timeout — port not reachable from here", None, None
    except ConnectionRefusedError:
        return "unreachable", "connection refused — nothing listening", None, None
    except OSError as e:
        return "unreachable", f"{type(e).__name__}: {e}", None, None

    try:
        with raw:
            try:
                # server_hostname drives BOTH SNI and cert validation, so it
                # stays the public name even when dialling an internal address.
                tls = ctx.wrap_socket(raw, server_hostname=host)
            except ssl.SSLError as e:
                return "refused", f"TLS: {e.reason or e}", None, None
            except (socket.timeout, TimeoutError):
                return "unreachable", "timeout during TLS handshake", None, None

            with tls:
                alpn = tls.selected_alpn_protocol()
                tls.settimeout(timeout)

                body = b""
                if instance:
                    enc = instance.encode()
                    body = b"\x0a" + _hpack_int(len(enc), 7) + enc
                grpc_msg = b"\x00" + struct.pack(">I", len(body)) + body

                block = b"".join([
                    _hpack_header(b":method", b"POST"),
                    _hpack_header(b":scheme", b"https"),
                    _hpack_header(b":path", CAPABILITIES_PATH),
                    _hpack_header(b":authority", host.encode()),
                    _hpack_header(b"content-type", b"application/grpc+proto"),
                    _hpack_header(b"te", b"trailers"),
                    _hpack_header(b"grpc-accept-encoding", b"identity"),
                    _hpack_header(b"user-agent", b"rbe-preflight/2"),
                ])

                message = None
                frames = 0
                try:
                    tls.sendall(
                        PREFACE
                        + _frame(SETTINGS, 0, 0)
                        + _frame(HEADERS, END_HEADERS, 1, block)
                        + _frame(DATA, END_STREAM, 1, grpc_msg)
                    )
                    while True:
                        frame = _read_frame(tls)
                        if frame is None:
                            break
                        frames += 1
                        ftype, flags, stream, payload = frame
                        if ftype == SETTINGS and not flags & ACK:
                            tls.sendall(_frame(SETTINGS, ACK, 0))
                        elif ftype == PING and not flags & ACK:
                            tls.sendall(_frame(PING, ACK, 0, payload))
                        elif ftype == DATA and stream == 1 and len(payload) > 5:
                            # 1 byte compression flag + 4 byte big-endian length
                            message = payload[5:]
                        elif ftype == RST_STREAM and stream == 1:
                            code = int.from_bytes(payload[:4], "big")
                            return "rejected", f"RST_STREAM code {code}", alpn, None
                        elif ftype == GOAWAY:
                            code = int.from_bytes(payload[4:8], "big")
                            return "rejected", f"GOAWAY code {code}", alpn, None
                        if stream == 1 and flags & END_STREAM and ftype != DATA:
                            break
                except (socket.timeout, TimeoutError):
                    if message is None:
                        return "unreachable", "timeout awaiting response", alpn, None
                except (ssl.SSLError, OSError) as e:
                    if message is None:
                        # TLS 1.3 sends the certificate_required alert AFTER
                        # wrap_socket() has already returned, so a TLS-layer
                        # refusal lands here rather than in the handshake. If
                        # not one frame arrived, nothing above TLS ever ran —
                        # which layer refused us is the first thing an operator
                        # needs to know, so do not guess it wrong.
                        layer = "rejected" if frames else "refused"
                        reason = getattr(e, "reason", None) or e
                        return layer, f"TLS: {reason}", alpn, None

                if message is None:
                    return "rejected", "no response message (trailers-only)", alpn, None
                return "ok", None, alpn, message
    except OSError as e:
        return "unreachable", f"{type(e).__name__}: {e}", None, None


def anonymous_ctx(ca):
    ctx = ssl.create_default_context(cafile=ca)
    ctx.set_alpn_protocols(["h2"])
    return ctx


def client_ctx(ca, cert, key):
    ctx = ssl.create_default_context(cafile=ca)
    ctx.load_cert_chain(certfile=cert, keyfile=key)
    ctx.set_alpn_protocols(["h2"])
    return ctx


def key_is_pkcs1(path):
    """True for a `BEGIN RSA PRIVATE KEY` (PKCS#1) key.

    Worth reporting even though every check in this script passes on one.
    Bazel's TLS stack reads PKCS#8 only; handed PKCS#1 it disables the remote
    backend with a WARNING and builds locally, so the lane goes green having
    used no cache at all. This probe, OpenSSL and grpcurl all accept the key
    happily, which is exactly what makes the failure hard to find.
    """
    try:
        with open(path) as fh:
            return "BEGIN RSA PRIVATE KEY" in fh.read()
    except OSError:
        return False


def _human(n):
    return f"{n} bytes ({n / (1 << 20):.1f} MiB)" if n >= 1 << 20 else f"{n} bytes"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--endpoint", required=True, help="host:port")
    ap.add_argument("--instance", default="", help="Buildbarn instance name")
    ap.add_argument("--cert", help="PEM client certificate")
    ap.add_argument("--key", help="PEM client key")
    ap.add_argument("--ca", help="PEM CA that signed the SERVER cert")
    ap.add_argument("--timeout", type=float, default=15.0)
    ap.add_argument(
        "--connect-to",
        metavar="HOST:PORT",
        help="Dial this address but keep --endpoint's name for SNI and cert "
        "validation. Lets the probe run against the VM directly while the "
        "public port is still firewalled.",
    )
    ap.add_argument(
        "--expect-execution",
        action="store_true",
        help="Require the server to advertise remote execution. Off by default: "
        "the cache-only deployment must NOT advertise it.",
    )
    ap.add_argument(
        "--allow-anonymous",
        action="store_true",
        help="Do not fail when the endpoint serves unauthenticated clients. "
        "Only for a deliberately public read-only mirror — never for a CAS.",
    )
    args = ap.parse_args()

    def split(hostport, what):
        if ":" not in hostport:
            sys.exit(f"{what} must be host:port")
        h, p = hostport.rsplit(":", 1)
        return h.rstrip("."), int(p)

    host, port = split(args.endpoint, "--endpoint")
    connect_to = split(args.connect_to, "--connect-to") if args.connect_to else None
    if bool(args.cert) != bool(args.key):
        sys.exit("--cert and --key must be given together")

    failed = False
    print(f"endpoint: {host}:{port}   instance: {args.instance or '(default)'}")
    if connect_to:
        print(f"dialling: {connect_to[0]}:{connect_to[1]} (SNI stays {host})")
    print()

    # ── 1. the safety property ───────────────────────────────────────────
    # Deliberately attempt the dangerous thing: an unauthenticated RPC. A
    # server that requires a client certificate answers with no message,
    # whether it refuses the handshake or the call. One that answers is
    # serving anonymous clients, which for a CAS is the RCE surface.
    kind, err, _, msg = _rpc(host, port, anonymous_ctx(args.ca), args.instance,
                             connect_to, args.timeout)
    if kind == "unreachable":
        print(f"[{BAD}] INCONCLUSIVE — could not reach the endpoint ({err})")
        print("        This is NOT a pass. An unreachable port proves nothing")
        print("        about whether mTLS is enforcing; run this from somewhere")
        print("        that can reach the frontend while it is still firewalled")
        print("        (--connect-to dials an internal address directly).")
        failed = True
    elif kind in ("rejected", "refused"):
        where = "at the gRPC layer" if kind == "rejected" else "at the TLS layer"
        print(f"[{OK}] anonymous GetCapabilities rejected {where} — {err}")
    else:
        if args.allow_anonymous:
            print(f"[{WARN}] anonymous GetCapabilities SUCCEEDED (allowed by flag)")
        else:
            print(f"[{BAD}] anonymous GetCapabilities SUCCEEDED — mTLS is NOT enforcing")
            print("        A writable unauthenticated CAS lets anyone place a")
            print("        poisoned action result and have it executed.")
            print("        Do NOT expose this port. Fix client-cert verification.")
            failed = True

    # ── 2. the credential actually works ─────────────────────────────────
    if not args.cert:
        print(f"[{WARN}] no --cert/--key given; skipped the authenticated checks")
        print("        Safety check above still ran, which is the important one.")
    else:
        kind, err, alpn, msg = _rpc(host, port, client_ctx(args.ca, args.cert, args.key),
                                    args.instance, connect_to, args.timeout)
        if kind != "ok":
            print(f"[{BAD}] authenticated GetCapabilities failed — {err}")
            print("        The server may not trust the issuing CA, the cert may be")
            print("        expired or revoked, or the instance name may be wrong.")
            print("        Check `issuing_ca` is loaded on the frontend and that")
            print(f"        --instance matches the server's ({args.instance!r}).")
            failed = True
        else:
            print(f"[{OK}] authenticated GetCapabilities succeeded ({len(msg)} byte reply)")

            if key_is_pkcs1(args.key):
                print(f"[{WARN}] the key is PKCS#8's older cousin, PKCS#1")
                print("        This probe accepts it and so does OpenSSL, but BAZEL")
                print("        does not — it would log a TLS warning, disable the")
                print("        remote backend and build locally, passing while using")
                print("        no cache. Convert it:")
                print("            openssl pkcs8 -topk8 -nocrypt -in k.pem -out k8.pem")

            # ── 3. gRPC needs h2 end to end ──────────────────────────────
            if alpn == "h2":
                print(f"[{OK}] ALPN negotiated h2")
            else:
                print(f"[{BAD}] ALPN negotiated {alpn!r}, not 'h2'")
                print("        gRPC needs HTTP/2 end to end. Something in front of")
                print("        the frontend is downgrading it.")
                failed = True

            # ── 4. report what the server actually said ──────────────────
            # "Verify by evidence, not by green": a lane that saw nothing to
            # do also passes, so print the decoded answer and assert on it.
            caps = parse_capabilities(msg)
            print()
            if caps["low"] and caps["high"]:
                print(f"         REAPI {caps['low']} – {caps['high']}")
            names = [DIGESTS.get(d, str(d)) for d in caps["digests"]]
            if names:
                print(f"         digest functions: {', '.join(names)}")
                if "SHA256" not in names:
                    print(f"[{BAD}] server does not offer SHA256, which .bazelrc assumes")
                    failed = True
            if caps["max_batch"]:
                print(f"         max batch total size: {_human(caps['max_batch'])}")
            if caps["compressors"]:
                comp = [COMPRESSORS.get(c, str(c)) for c in caps["compressors"]]
                print(f"         compressors: {', '.join(comp)}")
            if caps["ac_update"] is not None:
                state = "enabled" if caps["ac_update"] else "READ-ONLY"
                print(f"         action cache updates: {state}")
                if not caps["ac_update"]:
                    print(f"[{WARN}] the AC is read-only — builds will never populate it")

            advertised = bool(caps["exec_enabled"])
            if args.expect_execution and not advertised:
                print(f"[{BAD}] remote execution requested but the server does not offer it")
                failed = True
            elif advertised and not args.expect_execution:
                # RBE-SETUP.md §8: cache-only must come up green first, alone.
                print(f"[{WARN}] server advertises remote EXECUTION")
                print("        Expected cache-only at this stage. If workers are")
                print("        live this is fine; pass --expect-execution to assert it.")
            else:
                print(f"         remote execution: {'advertised' if advertised else 'not advertised (cache-only)'}")

    print()
    if failed:
        print("PREFLIGHT FAILED — do not expose this endpoint.")
        return 1
    print("preflight ok")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(2)
