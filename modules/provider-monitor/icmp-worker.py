"""Sonda Linux sem socket raw. Entrada: endereços IP literais já autorizados pelo backend."""
import ipaddress
import json
import os
import random
import selectors
import socket
import struct
import sys
import time

selector = selectors.DefaultSelector()
selector.register(sys.stdin, selectors.EVENT_READ, 'control')
sockets = {}
for family, protocol in [(socket.AF_INET, socket.IPPROTO_ICMP), (socket.AF_INET6, socket.IPPROTO_ICMPV6)]:
    try:
        sock = socket.socket(family, socket.SOCK_DGRAM, protocol)
        sock.setblocking(False)
        selector.register(sock, selectors.EVENT_READ, family)
        sockets[family] = sock
    except OSError as exc:
        print('ICMP indisponível:', family.name, str(exc), file=sys.stderr, flush=True)
if not sockets:
    sys.exit(3)

def checksum(data):
    total = sum(struct.unpack('!8H', data))
    while total >> 16:
        total = (total & 65535) + (total >> 16)
    return (~total) & 65535

due, pending = {}, {}
control = b''
seq = 0
events = []
next_tick = time.monotonic()
while True:
    for key, _ in selector.select(max(0, next_tick-time.monotonic())):
        if key.data == 'control':
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                sys.exit()
            control += chunk
            while b'\n' in control:
                line, control = control.split(b'\n', 1)
                targets = {str(ipaddress.ip_address(ip)) for ip in json.loads(line)}
                due = {ip:due.get(ip, time.monotonic()+random.random()) for ip in targets}
            continue
        while True:
            try:
                packet, peer = key.fileobj.recvfrom(1024)
            except BlockingIOError:
                break
            except OSError:
                break
            ip = peer[0]
            if len(packet) != 16 or packet[0] != (0 if key.data == socket.AF_INET else 129):
                continue
            stamp = struct.unpack('!Q',packet[8:])[0]
            if pending.get(ip) == stamp:
                del pending[ip]
                events.append([ip, round((time.monotonic_ns()-stamp)/1e6, 2)])
    now = time.monotonic()
    if now < next_tick:
        continue
    next_tick = now+0.025
    for ip, stamp in list(pending.items()):
        if time.monotonic_ns()-stamp >= 900000000:
            del pending[ip]
            if ip in due: events.append([ip,None])
    for ip, when in due.items():
        if when > now: continue
        due[ip] = now+1
        family = socket.AF_INET6 if ':' in ip else socket.AF_INET
        sock = sockets.get(family)
        if sock is None: continue
        stamp = time.monotonic_ns()
        seq = (seq+1) & 65535
        kind = 128 if family == socket.AF_INET6 else 8
        packet = struct.pack('!BBHHHQ',kind,0,0,0,seq,stamp)
        if family == socket.AF_INET:
            packet = packet[:2]+struct.pack('!H',checksum(packet))+packet[4:]
        try:
            sock.sendto(packet,(ip,0))
            pending[ip] = stamp
        except OSError:
            events.append([ip,None])
    if events:
        print(json.dumps(events,separators=(',',':')),flush=True)
        events.clear()
