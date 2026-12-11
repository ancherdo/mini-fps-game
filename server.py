import json
import os
import random
import string
import time
import threading
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse
from pathlib import Path

PORT = int(os.environ.get('PORT', '3000'))
MAX_PLAYERS = 6
MAP = {"minX": -24, "maxX": 24, "minZ": -24, "maxZ": 24}
SPAWNS = [
    {"x": -18, "y": 1.6, "z": -18},
    {"x": 18, "y": 1.6, "z": -18},
    {"x": -18, "y": 1.6, "z": 18},
    {"x": 18, "y": 1.6, "z": 18},
    {"x": 0, "y": 1.6, "z": -20},
    {"x": 0, "y": 1.6, "z": 20},
]

rooms = {}
lock = threading.Lock()


def now():
    return time.time()


def make_code(n=5):
    chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    return "".join(random.choice(chars) for _ in range(n))


def safe_name(name):
    s = str(name or "Player").strip()[:16]
    return s or "Player"


def clamp(v, a, b):
    return max(a, min(b, v))


def pick_spawn(room):
    used = set((round(p["x"]), round(p["z"])) for p in room["players"].values())
    for sp in SPAWNS:
        k = (round(sp["x"]), round(sp["z"]))
        if k not in used:
            return dict(sp)
    return dict(random.choice(SPAWNS))


def room_public(room):
    return {
        "code": room["code"],
        "maxPlayers": MAX_PLAYERS,
        "players": [
            {
                "id": p["id"],
                "name": p["name"],
                "hp": p["hp"],
                "kills": p["kills"],
                "deaths": p["deaths"],
                "alive": p["hp"] > 0,
            }
            for p in room["players"].values()
        ],
    }


def game_state(room):
    return {
        "code": room["code"],
        "players": [
            {
                "id": p["id"],
                "name": p["name"],
                "x": p["x"],
                "y": p["y"],
                "z": p["z"],
                "ry": p["ry"],
                "pitch": p["pitch"],
                "hp": p["hp"],
                "kills": p["kills"],
                "deaths": p["deaths"],
                "alive": p["hp"] > 0,
            }
            for p in room["players"].values()
        ],
    }


def ray_hits_player(origin, direction, target, shooter_id):
    if target["id"] == shooter_id or target["hp"] <= 0:
        return None
    cx, cy, cz = target["x"], target["y"], target["z"]
    radius = 0.6
    ox, oy, oz = origin["x"] - cx, origin["y"] - cy, origin["z"] - cz
    b = ox * direction["x"] + oy * direction["y"] + oz * direction["z"]
    c = ox * ox + oy * oy + oz * oz - radius * radius
    h = b * b - c
    if h < 0:
        return None
    t = -b - h ** 0.5
    if t <= 0:
        return None
    hit_y = origin["y"] + direction["y"] * t
    head = hit_y > target["y"] + 0.25
    return {"t": t, "head": head}


def get_room(code):
    if not code:
        return None
    return rooms.get(str(code).upper())


def ensure_player(room, token):
    p = room["players"].get(token)
    if p:
        p["lastSeen"] = now()
    return p


def cleanup_rooms():
    while True:
        time.sleep(2)
        with lock:
            stale_rooms = []
            for code, room in rooms.items():
                stale = [tid for tid, p in room["players"].items() if now() - p["lastSeen"] > 8]
                for tid in stale:
                    # notify others by adding roomUpdate event
                    name = room["players"][tid]["name"]
                    del room["players"][tid]
                    for other in room["players"].values():
                        other["events"].append({"type": "roomUpdate", "room": room_public(room)})
                if not room["players"]:
                    stale_rooms.append(code)
            for code in stale_rooms:
                del rooms[code]


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml; charset=utf-8",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(Path(__file__).parent / "public"), **kwargs)

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, obj, status=200):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        if self.path == "/api/ping":
            return self._send_json({"ok": True, "t": time.time()})
        return super().do_GET()

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path
        body = self._read_json()
        with lock:
            if path == "/api/create":
                return self._create_room(body)
            if path == "/api/join":
                return self._join_room(body)
            if path == "/api/state":
                return self._state(body)
            if path == "/api/shoot":
                return self._shoot(body)
            if path == "/api/leave":
                return self._leave(body)
        self._send_json({"ok": False, "error": "Not found"}, 404)

    def _create_room(self, body):
        password = str(body.get("password", "")).strip()
        if len(password) < 3:
            return self._send_json({"ok": False, "error": "Пароль слишком короткий (мин. 3 символа)."})
        code = make_code()
        while code in rooms:
            code = make_code()
        room = {"code": code, "password": password, "players": {}, "createdAt": now()}
        rooms[code] = room
        return self._join_room({"name": body.get("name"), "code": code, "password": password}, room=room)

    def _join_room(self, body, room=None):
        name = safe_name(body.get("name"))
        code = str(body.get("code", "")).strip().upper()
        password = str(body.get("password", "")).strip()
        room = room or get_room(code)
        if not room:
            return self._send_json({"ok": False, "error": "Комната не найдена."})
        if password != room["password"]:
            return self._send_json({"ok": False, "error": "Неверный пароль."})
        if len(room["players"]) >= MAX_PLAYERS:
            return self._send_json({"ok": False, "error": "Комната заполнена (макс. 6)."})
        token = "p_" + "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(16))
        spawn = pick_spawn(room)
        player = {
            "id": token,
            "token": token,
            "name": name,
            "x": spawn["x"], "y": spawn["y"], "z": spawn["z"],
            "ry": 0.0, "pitch": 0.0,
            "hp": 100, "kills": 0, "deaths": 0,
            "lastShot": 0.0, "lastSeen": now(),
            "events": [],
        }
        room["players"][token] = player
        for other in room["players"].values():
            other["events"].append({"type": "roomUpdate", "room": room_public(room)})
        player["events"].append({"type": "gameState", "state": game_state(room)})
        return self._send_json({"ok": True, "code": room["code"], "playerId": token, "maxPlayers": MAX_PLAYERS})

    def _state(self, body):
        room = get_room(body.get("code"))
        token = str(body.get("token", ""))
        if not room:
            return self._send_json({"ok": False, "error": "Комната не найдена."})
        p = ensure_player(room, token)
        if not p:
            return self._send_json({"ok": False, "error": "Игрок не найден."})
        if p["hp"] > 0:
            x = body.get("x"); z = body.get("z"); ry = body.get("ry"); pitch = body.get("pitch")
            if isinstance(x, (int, float)): p["x"] = clamp(float(x), MAP["minX"], MAP["maxX"])
            if isinstance(z, (int, float)): p["z"] = clamp(float(z), MAP["minZ"], MAP["maxZ"])
            if isinstance(ry, (int, float)): p["ry"] = float(ry)
            if isinstance(pitch, (int, float)): p["pitch"] = clamp(float(pitch), -1.2, 1.2)
            p["y"] = 1.6
        events = p["events"][:]
        p["events"].clear()
        # always include latest state snapshot
        return self._send_json({"ok": True, "state": game_state(room), "room": room_public(room), "events": events})

    def _shoot(self, body):
        room = get_room(body.get("code"))
        token = str(body.get("token", ""))
        if not room:
            return self._send_json({"ok": False, "error": "Комната не найдена."})
        shooter = ensure_player(room, token)
        if not shooter or shooter["hp"] <= 0:
            return self._send_json({"ok": False, "error": "Нет игрока."})
        t = now()
        if t - shooter["lastShot"] < 0.12:
            return self._send_json({"ok": True})
        shooter["lastShot"] = t

        d = body.get("dir") or {}
        o = body.get("origin") or {}
        try:
            dx, dy, dz = float(d["x"]), float(d["y"]), float(d["z"])
            ox, oy, oz = float(o["x"]), float(o["y"]), float(o["z"])
        except Exception:
            return self._send_json({"ok": False, "error": "bad data"})
        length = (dx*dx + dy*dy + dz*dz) ** 0.5
        if length < 0.001:
            return self._send_json({"ok": False, "error": "bad dir"})
        direction = {"x": dx/length, "y": dy/length, "z": dz/length}
        origin = {"x": ox, "y": oy, "z": oz}

        hit_player = None
        hit_t = 1e9
        head = False
        for target in room["players"].values():
            hit = ray_hits_player(origin, direction, target, shooter["id"])
            if hit and hit["t"] < hit_t:
                hit_t = hit["t"]
                hit_player = target
                head = hit["head"]

        result = {"type": "shot", "shooterId": shooter["id"], "hit": False, "origin": origin, "dir": direction}
        if hit_player:
            damage = 100 if head else 34
            hit_player["hp"] -= damage
            result.update({
                "hit": True,
                "targetId": hit_player["id"],
                "targetName": hit_player["name"],
                "damage": damage,
                "head": head,
                "killed": hit_player["hp"] <= 0,
            })
            if hit_player["hp"] <= 0:
                hit_player["hp"] = 0
                hit_player["deaths"] += 1
                shooter["kills"] += 1
                kill_evt = {"type": "kill", "killer": shooter["name"], "victim": hit_player["name"], "head": head}
                for other in room["players"].values():
                    other["events"].append(kill_evt)
                # schedule respawn
                def do_respawn(code, tid):
                    time.sleep(2.0)
                    with lock:
                        r = rooms.get(code)
                        if not r: return
                        tplayer = r["players"].get(tid)
                        if not tplayer: return
                        sp = pick_spawn(r)
                        tplayer.update({"x": sp["x"], "y": sp["y"], "z": sp["z"], "hp": 100, "pitch": 0.0, "ry": 0.0})
                        evt = {"type": "respawn", "id": tplayer["id"], "x": tplayer["x"], "y": tplayer["y"], "z": tplayer["z"]}
                        for other in r["players"].values():
                            other["events"].append(evt)
                            other["events"].append({"type": "roomUpdate", "room": room_public(r)})
                threading.Thread(target=do_respawn, args=(room["code"], hit_player["id"]), daemon=True).start()
            for other in room["players"].values():
                other["events"].append({"type": "roomUpdate", "room": room_public(room)})
        for other in room["players"].values():
            other["events"].append(result)
        return self._send_json({"ok": True})

    def _leave(self, body):
        room = get_room(body.get("code"))
        token = str(body.get("token", ""))
        if not room:
            return self._send_json({"ok": True})
        if token in room["players"]:
            del room["players"][token]
            for other in room["players"].values():
                other["events"].append({"type": "roomUpdate", "room": room_public(room)})
        if not room["players"]:
            rooms.pop(room["code"], None)
        return self._send_json({"ok": True})


if __name__ == "__main__":
    threading.Thread(target=cleanup_rooms, daemon=True).start()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"Mini FPS server running on http://localhost:{PORT}")
    print("Open this URL in your browser. Share it with friends (or use a tunnel) to play online.")
    server.serve_forever()
