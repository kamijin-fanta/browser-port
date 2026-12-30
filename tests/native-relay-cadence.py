#!/usr/bin/env python3
"""Opt-in native loopback transport benchmark; requires websockets==16.0.

No Chrome, encoder, decoder, capture, media, or live Program is involved.
A nonzero exit means incomplete/invalid delivery or a failed setup.
"""

import argparse
import collections
import json
import multiprocessing as mp
import os
import socket
import struct
import subprocess
import tempfile
import time

from websockets.sync.client import connect


def distribution(values):
    ordered = sorted(values)
    if not ordered:
        return None

    def percentile(fraction):
        from math import ceil

        return round(ordered[ceil(fraction * len(ordered)) - 1], 3)

    return {
        "p50": percentile(0.5),
        "p95": percentile(0.95),
        "max": percentile(1),
    }


def cadence(stamps, period):
    gaps = [b - a for a, b in zip(stamps, stamps[1:])]
    span = stamps[-1] - stamps[0] if len(stamps) > 1 else 0
    return {
        "count": len(stamps),
        "wallFps": round((len(stamps) - 1) / span, 2) if span > 0 else None,
        "gapMs": distribution([gap * 1000 for gap in gaps]),
        "gapsOverTwoPeriods": sum(gap > 2 * period for gap in gaps),
    }


def payload_for(player, length):
    block = bytes((player * 31 + i * 17) & 255 for i in range(256))
    return (block * (length // len(block) + 1))[:length]


def publisher(port, player, fps, count, length, ready, go, done, results, start):
    with connect(
        f"ws://127.0.0.1:{port}", compression=None, proxy=None, max_size=8 * 1024 * 1024
    ) as ws:
        ws.send(
            json.dumps(
                {"type": "hello", "role": "browser-port-extension", "protocolVersion": 1}
            )
        )
        # Another extension can broadcast stats between registration and
        # the hello acknowledgement. Only ignore that known read-only
        # status, never an error or unexpected handshake response.
        deadline = time.monotonic() + 3
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("publisher hello acknowledgement timed out")
            reply = json.loads(ws.recv(timeout=remaining))
            if reply.get("type") == "hello-ack":
                assert reply.get("role") == "browser-port-extension"
                assert reply.get("protocolVersion") == 1
                break
            assert (reply.get("type"), reply.get("event")) == (
                "status", "browser-port-stats"
            ), f"unexpected publisher handshake response: {reply}"
        ws.send(
            json.dumps(
                {
                    "type": "video-source-v1",
                    "state": "start",
                    "playerId": player,
                    "title": f"Synthetic {player}",
                }
            )
        )
        # Prebuild deterministic bounded packets outside the measured period.
        # These are protocol fixtures, not decodable H.264 access units.
        data = payload_for(player, length)
        packets = [
            struct.pack("<BBBBIQI", 1, 1, int(i % 120 == 0), 0, player, i, length)
            + data
            for i in range(count)
        ]
        ready.put(("publisher", player))
        assert go.wait(10)
        stamps, send_cost = [], []
        error = None
        try:
            for i, packet in enumerate(packets):
                delay = start.value + i / fps - time.monotonic()
                if delay > 0:
                    time.sleep(delay)
                now = time.monotonic()
                ws.send(packet)
                stamps.append(now)
                send_cost.append((time.monotonic() - now) * 1000)
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
        results.put(("publisher", player, stamps, send_cost, error))
        done.wait(15)


def bind_watch(port, player):
    # Only retry the unbound list during setup. Once a generation is bound,
    # any retirement/gap is a measured delivery failure, never a retry.
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        ws = connect(
            f"ws://127.0.0.1:{port}/video-watch-v1",
            compression=None,
            proxy=None,
            max_size=8 * 1024 * 1024,
        )
        try:
            hello = json.loads(ws.recv(timeout=3))
            assert hello["type"] == "video-sources-v1"
            source = next(
                (row for row in hello["sources"] if row["playerId"] == player), None
            )
            if source is not None:
                ws.send(
                    json.dumps(
                        {
                            "type": "video-bind-v1",
                            "playerId": player,
                            "generation": source["generation"],
                        }
                    )
                )
                bound = json.loads(ws.recv(timeout=3))
                assert bound["type"] == "video-bound-v1"
                assert bound["playerId"] == player
                assert bound["generation"] == source["generation"]
                return ws
        except BaseException:
            ws.close()
            raise
        ws.close()
        time.sleep(0.02)
    raise RuntimeError("source not announced during setup")


def watcher(port, player, count, length, ready, go, done, results):
    with bind_watch(port, player) as ws:
        expected = payload_for(player, length)
        ready.put(("watcher", player))
        assert go.wait(10)
        stamps, sequences, error = [], [], None
        try:
            while len(sequences) < count:
                packet = ws.recv(timeout=2)
                now = time.monotonic()
                assert isinstance(packet, bytes), "expected binary Watch packet"
                assert len(packet) == 20 + length
                typ, ver, key, flags, lane, seq, declared = struct.unpack(
                    "<BBBBIQI", packet[:20]
                )
                assert (typ, ver, flags, lane, declared) == (1, 1, 0, player, length)
                assert seq < count and key == int(seq % 120 == 0)
                assert memoryview(packet)[20:] == expected, "packet bytes changed"
                sequences.append(seq)
                stamps.append(now)
        except Exception as exc:
            error = f"{type(exc).__name__}: {exc}"
        results.put(("watcher", player, stamps, sequences, error))
        done.wait(15)


def run(executable, fps, bitrate, count):
    with socket.socket() as reserve:
        reserve.bind(("127.0.0.1", 0))
        port = reserve.getsockname()[1]
    length = (bitrate + fps * 8 - 1) // (8 * fps)
    ctx = mp.get_context("spawn")
    ready, results, go = ctx.Queue(), ctx.Queue(), ctx.Event()
    pub_done, watch_done, start = ctx.Event(), ctx.Event(), ctx.Value("d", 0.0)
    publishers, watchers = [], []
    with tempfile.TemporaryFile() as log:
        agent = subprocess.Popen(
            [executable],
            env={
                **os.environ,
                "BROWSER_PORT_AGENT_BIND": f"127.0.0.1:{port}",
                "BROWSER_PORT_HEADLESS": "1",
                "BROWSER_PORT_NDI_AVAILABLE": "false",
                "BROWSER_PORT_VIDEO_WATCH_DIAGNOSTICS": "1",
            },
            stdout=log,
            stderr=log,
        )
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if agent.poll() is not None:
                    raise RuntimeError("Agent exited during startup")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                        break
                except OSError:
                    time.sleep(0.02)
            else:
                raise RuntimeError("Agent did not start")

            for player in (1, 2):
                proc = ctx.Process(
                    target=publisher,
                    args=(
                        port, player, fps, count, length, ready, go, pub_done, results, start
                    ),
                )
                proc.start()
                publishers.append(proc)
            assert {ready.get(timeout=5) for _ in range(2)} == {
                ("publisher", 1), ("publisher", 2)
            }

            # Each Watch waits for its announced source before binding.
            for player in (1, 2):
                proc = ctx.Process(
                    target=watcher,
                    args=(port, player, count, length, ready, go, watch_done, results),
                )
                proc.start()
                watchers.append(proc)
            assert {ready.get(timeout=5) for _ in range(2)} == {
                ("watcher", 1), ("watcher", 2)
            }

            # Four separate processes: neither the two send schedules nor
            # either receiver needs to wait for the other's Python event loop.
            start.value = time.monotonic() + 0.3
            go.set()
            records = {}
            for _ in range(4):
                role, player, *record = results.get(timeout=count / fps + 5)
                records[role, player] = record
            watch_done.set()
            for proc in watchers:
                proc.join(timeout=3)
            pub_done.set()
            for proc in publishers:
                proc.join(timeout=3)

            lanes = []
            for player in (1, 2):
                sent, cost, send_error = records["publisher", player]
                arrivals, sequences, read_error = records["watcher", player]
                errors = [error for error in (send_error, read_error) if error]
                valid_sequences = sequences == list(range(count))
                latency = [
                    (arrival - sent[seq]) * 1000
                    for arrival, seq in zip(arrivals, sequences)
                    if 0 <= seq < len(sent)
                ]
                # No loss, duplication, invalid packet or unverified send is success.
                passed = (
                    not errors
                    and len(sent) == count
                    and valid_sequences
                    and len(latency) == count
                    and all(value >= 0 for value in latency)
                )
                lanes.append(
                    {
                        "player": player,
                        "passedDelivery": passed,
                        "sent": cadence(sent, 1 / fps),
                        "received": cadence(arrivals, 1 / fps),
                        "producerSendMs": distribution(cost),
                        "producerLatenessMs": distribution(
                            [
                                max(0, stamp - (start.value + i / fps)) * 1000
                                for i, stamp in enumerate(sent)
                            ]
                        ),
                        "sendToArrivalMs": distribution(latency),
                        "sequenceCounts": {
                            "unique": len(set(sequences)),
                            "duplicates": sum(
                                n - 1 for n in collections.Counter(sequences).values()
                            ),
                        },
                        "errors": errors,
                    }
                )

            log.seek(0)
            agent_diagnostics = [
                line
                for line in log.read().decode(errors="replace").splitlines()
                if line.startswith("BrowserPort video-watch ")
            ]
            passed = all(lane["passedDelivery"] for lane in lanes)
            print(
                json.dumps(
                    {
                        "targetFps": fps,
                        "bitratePerDeck": bitrate,
                        "targetFramesPerDeck": count,
                        "payloadBytes": length,
                        "passedDelivery": passed,
                        "lanes": lanes,
                        "agentDiagnostics": agent_diagnostics,
                    }
                ),
                flush=True,
            )
            return passed
        finally:
            go.set()
            watch_done.set()
            pub_done.set()
            for proc in publishers + watchers:
                if proc.is_alive():
                    proc.terminate()
                proc.join(timeout=2)
            agent.terminate()
            try:
                agent.wait(timeout=2)
            except subprocess.TimeoutExpired:
                agent.kill()
                agent.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("agent", help="path to the locally built relay-only Agent")
    parser.add_argument("--fps", type=int, choices=[20, 30, 60], default=60)
    parser.add_argument(
        "--bitrate", type=int, choices=[8_000_000, 12_000_000, 30_000_000], default=30_000_000
    )
    parser.add_argument("--seconds", type=int, choices=range(1, 11), default=5)
    options = parser.parse_args()
    raise SystemExit(
        0
        if run(
            os.path.abspath(options.agent),
            options.fps,
            options.bitrate,
            options.fps * options.seconds,
        )
        else 1
    )
