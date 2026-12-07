#!/usr/bin/env python3
"""A stand-in session bus with one xdg-desktop-portal FileChooser on it, for pick-files' tests.

Every message the client sends is parsed by jeepney and every message this stub sends is marshalled
by jeepney, so a wrong length, alignment or signature fails here rather than on a desktop.

    pick-files-broker.py <socket> <report.json> <files|cancel|error> [uris.json]
"""
import json
import socket
import sys

from jeepney.low_level import Endianness, Header, HeaderFields, Message, MessageType, Parser

sock_path, report_path, mode = sys.argv[1], sys.argv[2], sys.argv[3]
uris = json.loads(sys.argv[4]) if len(sys.argv) > 4 else []

PORTAL = "org.freedesktop.portal.Desktop"
REQUEST = "org.freedesktop.portal.Request"
UNIQUE = ":1.42"
SENDER = UNIQUE[1:].replace(".", "_")

server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(sock_path)
server.listen(1)
connection, _ = server.accept()

# SASL: the client's credentials are already on this socket, so EXTERNAL is enough.
data = b""
while b"\r\n" not in data:
    data += connection.recv(4096)
assert data.startswith(b"\0AUTH EXTERNAL "), data[:48]
connection.sendall(b"OK 0123456789abcdef0123456789abcdef\r\n")
data = data.split(b"\r\n", 1)[1]
while b"BEGIN\r\n" not in data:
    data += connection.recv(4096)

report = {"calls": [], "rule": None, "open": None, "request_path": None, "errors": []}
parser = Parser()
serial = 0


def send(message):
    global serial
    serial += 1
    connection.sendall(message.serialise(serial=serial))


def header(message_type, fields):
    return Header(Endianness.little, message_type, 0, 1, 0, 0, fields)


def reply(call, signature=None, body=()):
    fields = {
        HeaderFields.reply_serial: call.header.serial,
        HeaderFields.destination: call.header.fields.get(HeaderFields.sender, ""),
    }
    if signature:
        fields[HeaderFields.signature] = signature
    send(Message(header(MessageType.method_return, fields), body))


def fail(call, name, text):
    send(Message(header(MessageType.error, {
        HeaderFields.reply_serial: call.header.serial,
        HeaderFields.error_name: name,
        HeaderFields.destination: call.header.fields.get(HeaderFields.sender, ""),
        HeaderFields.signature: "s",
    }), (text,)))


def handle(message):
    fields = message.header.fields
    member = fields.get(HeaderFields.member)
    report["calls"].append(member)
    if member == "Hello":
        reply(message, "s", (UNIQUE,))
    elif member == "AddMatch":
        report["rule"] = message.body[0]
        reply(message)
    elif member == "OpenFile":
        parent, title, options = message.body[0]
        report["open"] = {
            "parent": parent,
            "title": title,
            "options": {key: list(value) for key, value in options.items()},
        }
        token = options.get("handle_token", ("s", ""))[1]
        path = f"/org/freedesktop/portal/desktop/request/{SENDER}/{token}"
        report["request_path"] = path
        if mode == "error":
            fail(message, "org.freedesktop.portal.Error.Failed", "no portal here")
            return
        # The portal answers with the request object first, then the signal on it.
        reply(message, "(o)", ((path,),))
        code = 1 if mode == "cancel" else 0
        results = {} if code else {"uris": ("as", uris)}
        send(Message(header(MessageType.signal, {
            HeaderFields.path: path,
            HeaderFields.interface: REQUEST,
            HeaderFields.member: "Response",
            HeaderFields.sender: PORTAL,
            HeaderFields.signature: "(ua{sv})",
        }), ((code, results),)))
    else:
        report["errors"].append(f"unexpected call {member}")
        fail(message, "org.freedesktop.DBus.Error.UnknownMethod", f"no {member}")


for message in parser.feed(data.split(b"BEGIN\r\n", 1)[1]):
    handle(message)
while True:
    chunk = connection.recv(65536)
    if not chunk:
        break
    for message in parser.feed(chunk):
        handle(message)

with open(report_path, "w") as handle_:
    json.dump(report, handle_)
