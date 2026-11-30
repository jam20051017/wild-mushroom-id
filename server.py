#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
识菌 (Mushroom ID) —— 零依赖本地服务

职责：
  1. 托管 web/ 下的静态前端
  2. POST /api/identify  接收图片，调用视觉模型，返回结构化鉴定结果
  3. GET  /api/health    返回当前引擎状态

运行：
  python server.py                 # http://<局域网IP>:8000
  python server.py --port 8080
  python server.py --https         # 自签名 HTTPS，手机可用实时取景

配置（.env 或环境变量）：
  VISION_BASE_URL / VISION_API_KEY / VISION_MODEL
  未配置 API Key 时自动进入 demo 引擎（仅演示流程，不做真实鉴定）。
"""

import argparse
import base64
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib import error as urlerror
from urllib import request as urlrequest

ROOT = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(ROOT, "web")
DATA_DIR = os.path.join(ROOT, "data")
MAX_BODY = 14 * 1024 * 1024          # 单次请求上限 14MB
TIMEOUT = 90                          # 上游模型超时（秒）
SAFETY_LEVELS = ("deadly", "toxic", "caution", "edible", "unknown")

# 安全阈值：低于可食置信度就降级，宁可判存疑也不给"可食"结论
EDIBLE_MIN_CONF = 0.78
UNCERTAIN_MAX_CONF = 0.45

SYSTEM_PROMPT = """你是严谨的野生菌鉴定助手，服务对象是普通公众，安全高于一切。

请仔细观察图片，判断主体是否为真菌子实体（蘑菇），再给出鉴定意见。

必须遵守：
1. 只根据图片中真实可见的形态特征判断，不要编造看不到的特征。
2. 图片模糊、主体太小、非真菌、特征不足时，如实降低 confidence，并在 image_quality 中说明。
3. 宁可保守：不确定就降低 confidence，绝不为了给出答案而夸大把握。
4. 永远不要断言某菌"可以安全食用"。即使判定为可食，edibility 字段也必须包含"不得仅凭本结果采食"的提醒。
5. 必须指出容易混淆的相似种，尤其是其中的剧毒种类。

输出要求：只输出一个 JSON 对象，不要任何解释文字、不要 markdown 代码块。

JSON 字段：
{
  "is_fungus": true/false,
  "name_cn": "中文名，不确定时写最接近的类群，如「鹅膏属未知种」",
  "name_latin": "拉丁学名，不确定可留空字符串",
  "confidence": 0.0-1.0 的数字，表示你的把握程度,
  "safety": "deadly" | "toxic" | "caution" | "edible" | "unknown",
  "edibility": "一句话说明可食性与处理要求，含安全提醒",
  "features": ["图片中可观察到的 3-5 条关键形态特征"],
  "habitat": "可能的生长环境，不确定则留空字符串",
  "lookalikes": [{"name_cn": "相似种中文名", "name_latin": "拉丁名", "risk": "危险程度说明"}],
  "image_quality": "good" | "fair" | "poor",
  "advice": "给用户的下一步建议，一句话"
}

safety 取值含义：
  deadly  已知可致死
  toxic   有毒，不致命但会致病
  caution 需严格处理才可食，或误认风险高
  edible  公认可食（仍须提醒不得据此采食）
  unknown 无法判断
"""

USER_PROMPT = "请鉴定这张图片中的菌类。若画面中没有真菌子实体，请把 is_fungus 设为 false 并说明。"


# ----------------------------------------------------------------------------
# 配置
# ----------------------------------------------------------------------------
def load_config():
    cfg = {}
    env_path = os.path.join(ROOT, ".env")
    if os.path.isfile(env_path):
        try:
            with open(env_path, "r", encoding="utf-8-sig") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, val = line.split("=", 1)
                    cfg[key.strip()] = val.strip().strip('"').strip("'")
        except OSError as exc:
            log("读取 .env 失败: %s" % exc)
    for key in ("VISION_BASE_URL", "VISION_API_KEY", "VISION_MODEL", "PORT"):
        if os.environ.get(key):
            cfg[key] = os.environ[key]
    return cfg


def log(msg):
    sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), msg))


# ----------------------------------------------------------------------------
# 知识库
# ----------------------------------------------------------------------------
def load_species():
    path = os.path.join(DATA_DIR, "species.json")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh).get("species", [])
    except (OSError, ValueError) as exc:
        log("知识库加载失败: %s" % exc)
        return []


SPECIES = load_species()


def match_species(name_cn, latin):
    """按拉丁名精确 -> 属名 -> 中文名/别名 的顺序匹配本地知识库。"""
    latin = (latin or "").strip().lower()
    if latin:
        for item in SPECIES:
            if item["latin"].lower() == latin:
                return item
        genus = latin.split()[0]
        for item in SPECIES:
            if item["latin"].lower().split()[0] == genus:
                return item
    name_cn = (name_cn or "").strip()
    if name_cn:
        for item in SPECIES:
            names = [item["name_cn"]] + item.get("aliases", [])
            for candidate in names:
                if candidate and (candidate in name_cn or name_cn in candidate):
                    return item
    return None


# ----------------------------------------------------------------------------
# 视觉模型调用
# ----------------------------------------------------------------------------
def call_vision(cfg, data_uri):
    base = (cfg.get("VISION_BASE_URL") or "https://dashscope.aliyuncs.com/compatible-mode/v1").rstrip("/")
    url = base + "/chat/completions"
    payload = {
        "model": cfg.get("VISION_MODEL") or "qwen-vl-max-latest",
        "temperature": 0.2,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": data_uri}},
                    {"type": "text", "text": USER_PROMPT},
                ],
            },
        ],
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urlrequest.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + cfg["VISION_API_KEY"],
        },
        method="POST",
    )
    with urlrequest.urlopen(req, timeout=TIMEOUT) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    try:
        return data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise ValueError("上游返回格式异常: %s" % json.dumps(data, ensure_ascii=False)[:300])


def extract_json(text):
    """从模型输出里取出第一个完整 JSON 对象。"""
    if not text:
        raise ValueError("模型未返回内容")
    text = text.strip()
    fenced = re.search(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text)
    if fenced:
        text = fenced.group(1)
    else:
        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end <= start:
            raise ValueError("模型返回中未找到 JSON")
        text = text[start:end + 1]
    return json.loads(text)


# ----------------------------------------------------------------------------
# 结果规范化（安全优先）
# ----------------------------------------------------------------------------
def to_float(value, default=0.0):
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return max(0.0, min(1.0, num))


def normalize(raw, engine, model_name):
    """把模型输出统一成前端契约，并执行安全降级。"""
    if not isinstance(raw, dict):
        raw = {}

    is_fungus = bool(raw.get("is_fungus", True))
    name_cn = re.sub(r"[*_`#]+", "", str(raw.get("name_cn") or "")).strip()
    name_latin = str(raw.get("name_latin") or "").strip()
    confidence = to_float(raw.get("confidence"), 0.0)
    safety = str(raw.get("safety") or "unknown").strip().lower()
    if safety not in SAFETY_LEVELS:
        safety = "unknown"

    if not is_fungus:
        confidence = min(confidence, 0.6)
        safety = "unknown"

    # 安全降级：把握不足时不允许出现"可食"结论
    degraded = False
    if safety == "edible" and confidence < EDIBLE_MIN_CONF:
        safety = "caution"
        degraded = True
    if confidence < UNCERTAIN_MAX_CONF:
        if safety in ("edible", "caution"):
            safety = "unknown"
            degraded = True

    known = match_species(name_cn, name_latin)
    features = raw.get("features")
    if not isinstance(features, list):
        features = []
    features = [str(x).strip() for x in features if str(x).strip()][:6]
    if known and len(features) < 2:
        features = list(known.get("features", []))

    lookalikes = raw.get("lookalikes")
    if not isinstance(lookalikes, list):
        lookalikes = []
    clean_lookalikes = []
    for item in lookalikes[:5]:
        if isinstance(item, dict):
            clean_lookalikes.append({
                "name_cn": str(item.get("name_cn") or "").strip(),
                "name_latin": str(item.get("name_latin") or "").strip(),
                "risk": str(item.get("risk") or "").strip(),
            })
        elif isinstance(item, str) and item.strip():
            clean_lookalikes.append({"name_cn": item.strip(), "name_latin": "", "risk": ""})
    if not clean_lookalikes and known:
        for alias in known.get("lookalikes", []):
            clean_lookalikes.append({"name_cn": alias, "name_latin": "", "risk": "本地知识库记录的常见混淆种"})
    # 若相似种列表中含剧毒种类，前端需强提示
    danger_terms = ("毒", "鹅膏", "盔孢伞", "死亡", "致命")
    has_danger = any(
        any(term in (lk["name_cn"] + lk["risk"]) for term in danger_terms)
        for lk in clean_lookalikes
    )

    return {
        "ok": True,
        "engine": engine,
        "model": model_name,
        "is_fungus": is_fungus,
        "name_cn": name_cn or "未识别",
        "name_latin": name_latin or (known["latin"] if known else ""),
        "confidence": round(confidence, 3),
        "safety": safety,
        "safety_degraded": degraded,
        "edibility": str(raw.get("edibility") or "").strip() or (known.get("edibility", "") if known else ""),
        "toxin": known.get("toxin", "") if known else "",
        "features": features,
        "habitat": str(raw.get("habitat") or "").strip() or (known.get("habitat", "") if known else ""),
        "lookalikes": clean_lookalikes,
        "lookalike_danger": has_danger,
        "image_quality": str(raw.get("image_quality") or "fair").strip().lower(),
        "advice": str(raw.get("advice") or "").strip(),
        "matched_library": known["id"] if known else "",
    }


# ----------------------------------------------------------------------------
# demo 引擎：无 API Key 时用前端提取的图像特征给出保守的候选
# ----------------------------------------------------------------------------
def demo_identify(stats):
    """依据亮度/饱和度/色相/纹理给出低置信候选，仅用于跑通流程。"""
    lum = to_float(stats.get("lum"), 0.5)
    sat = to_float(stats.get("sat"), 0.3)
    hue = float(stats.get("hue") or 0.0) % 360.0
    detail = to_float(stats.get("detail"), 0.2)

    def build(species_id, confidence, advice):
        item = next((s for s in SPECIES if s["id"] == species_id), None)
        base = {
            "is_fungus": True,
            "confidence": confidence,
            "features": item["features"][:3] if item else [],
            "habitat": item.get("habitat", "") if item else "",
            "edibility": item.get("edibility", "") if item else "",
            "lookalikes": [{"name_cn": x, "name_latin": "", "risk": "演示模式的泛化提示"}
                           for x in (item.get("lookalikes", [])[:3] if item else [])],
            "advice": advice,
            "image_quality": "fair" if detail > 0.12 else "poor",
        }
        if item:
            base["name_cn"] = item["name_cn"]
            base["name_latin"] = item["latin"]
            base["safety"] = item["safety"]
        else:
            base.update({"name_cn": "未知伞菌", "name_latin": "", "safety": "unknown"})
        return base

    if lum < 0.22 or detail < 0.05:
        return build(None, 0.12, "画面过暗或过糊，请靠近目标、在自然光下重拍。")
    if sat < 0.12 and lum > 0.66:
        return build("amanita-exitialis", 0.34,
                     "画面以白色高亮主体为主。白色伞菌中剧毒种类占比高，切勿采食，请重拍菌柄基部与菌褶细节。")
    if 25 <= hue <= 55 and sat > 0.45:
        return build("amanita-muscaria", 0.30,
                     "偏橙黄色高饱和主体。这类颜色常见于毒蝇鹅膏与鸡油菌，二者毒性天差地别，必须请专业人员确认。")
    if 8 <= hue < 25 and 0.25 <= lum <= 0.5:
        return build("lanmaoa-asiatica", 0.28,
                     "偏红褐色主体。若菌肉伤后变蓝，多为见手青类，必须彻底炒熟；不能确定时不要食用。")
    if 70 <= hue <= 165:
        return build("russula-virescens", 0.27,
                     "偏绿色主体。注意与亚稀褶红菇（剧毒、伤后变黑）区分，仅凭颜色无法定论。")
    if detail > 0.22:
        return build("thelephora-ganbajun", 0.24,
                     "纹理复杂、表面起伏明显。请补充整体形态与生长基质的照片再判断。")
    return build(None, 0.18, "特征不足，无法给出候选。建议靠近拍摄菌盖正面、菌褶和菌柄基部各一张。")


# ----------------------------------------------------------------------------
# HTTP 处理
# ----------------------------------------------------------------------------
class Handler(SimpleHTTPRequestHandler):
    server_version = "ShiJun/1.0"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    # 静默 favicon 之类的高频 404 噪音，保留有用日志
    def log_message(self, fmt, *args):
        message = fmt % args
        if " 404 " in message and "favicon" in message:
            return
        log(message)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?")[0] == "/api/health":
            engine = "vision" if API_KEY else "demo"
            self.send_json(200, {
                "ok": True,
                "engine": engine,
                "model": MODEL_NAME if API_KEY else "demo-heuristic",
                "species_count": len(SPECIES),
                "notice": "" if API_KEY else "未配置视觉模型 API Key，当前为演示模式，结论不具备鉴定价值。",
            })
            return
        if self.path.split("?")[0].startswith("/api/"):
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        super().do_GET()

    def do_POST(self):
        if self.path.split("?")[0] != "/api/identify":
            self.send_json(404, {"ok": False, "error": "接口不存在"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            self.send_json(400, {"ok": False, "error": "请求体为空"})
            return
        if length > MAX_BODY:
            self.send_json(413, {"ok": False, "error": "图片过大，请压缩后重试"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self.send_json(400, {"ok": False, "error": "请求格式错误"})
            return

        image = payload.get("image") or ""
        if not isinstance(image, str) or not image.startswith("data:image/"):
            self.send_json(400, {"ok": False, "error": "缺少有效的图片数据"})
            return

        started = time.time()
        try:
            if not API_KEY:
                result = normalize(demo_identify(payload.get("stats") or {}), "demo", "demo-heuristic")
            else:
                content = call_vision(CFG, image)
                result = normalize(extract_json(content), "vision", MODEL_NAME)
            result["elapsed_ms"] = int((time.time() - started) * 1000)
            self.send_json(200, result)
        except urlerror.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8")[:300]
            except Exception:
                pass
            log("上游 HTTP %s: %s" % (exc.code, detail))
            self.send_json(502, {"ok": False, "error": "视觉模型返回错误（HTTP %s）" % exc.code,
                                 "detail": detail})
        except urlerror.URLError as exc:
            log("上游连接失败: %s" % exc)
            self.send_json(502, {"ok": False, "error": "无法连接视觉模型服务，请检查网络或 VISION_BASE_URL"})
        except (ValueError, json.JSONDecodeError) as exc:
            log("结果解析失败: %s" % exc)
            self.send_json(502, {"ok": False, "error": "模型输出无法解析，请重试或更换模型"})
        except Exception as exc:  # 兜底，避免线程异常无声退出
            log("未预期错误: %r" % exc)
            self.send_json(500, {"ok": False, "error": "服务内部错误"})


# ----------------------------------------------------------------------------
# 启动辅助
# ----------------------------------------------------------------------------
def lan_ip():
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("8.8.8.8", 80))
        return sock.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        sock.close()


def ensure_cert():
    cert_dir = os.path.join(ROOT, "certs")
    cert = os.path.join(cert_dir, "cert.pem")
    key = os.path.join(cert_dir, "key.pem")
    if os.path.isfile(cert) and os.path.isfile(key):
        return cert, key
    os.makedirs(cert_dir, exist_ok=True)
    ip = lan_ip()
    cmd = [
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825",
        "-keyout", key, "-out", cert,
        "-subj", "/CN=shijun.local",
        "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:" + ip,
    ]
    try:
        subprocess.check_call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.CalledProcessError):
        cmd.remove("-addext")
        cmd.remove("subjectAltName=DNS:localhost,IP:127.0.0.1,IP:" + ip)
        subprocess.check_call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cert, key


def main():
    global CFG, API_KEY, MODEL_NAME
    parser = argparse.ArgumentParser(description="识菌本地服务")
    parser.add_argument("--port", type=int, default=0, help="监听端口，默认 8000")
    parser.add_argument("--https", action="store_true", help="启用自签名 HTTPS（手机实时取景需要）")
    args = parser.parse_args()

    CFG = load_config()
    API_KEY = CFG.get("VISION_API_KEY", "").strip()
    MODEL_NAME = CFG.get("VISION_MODEL", "qwen-vl-max-latest").strip() or "qwen-vl-max-latest"
    port = args.port or int(str(CFG.get("PORT") or 8000).strip() or 8000)

    handler_map = {".webmanifest": "application/manifest+json",
                   ".json": "application/json; charset=utf-8",
                   ".js": "text/javascript; charset=utf-8",
                   ".svg": "image/svg+xml",
                   ".css": "text/css; charset=utf-8"}
    Handler.extensions_map = dict(SimpleHTTPRequestHandler.extensions_map)
    Handler.extensions_map.update(handler_map)

    httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    scheme = "http"
    if args.https:
        try:
            cert, key = ensure_cert()
            ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ctx.load_cert_chain(cert, key)
            httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
            scheme = "https"
        except Exception as exc:
            httpd.server_close()
            print("生成自签名证书失败: %s" % exc)
            print("请确认已安装 openssl；或直接运行 python server.py 使用 HTTP 模式。")
            return

    engine = "视觉模型 · " + MODEL_NAME if API_KEY else "演示模式（未配置 API Key）"
    print("")
    print("  识菌 · Mushroom ID")
    print("  ----------------------------------------")
    print("  引擎      : " + engine)
    print("  知识库    : %d 种" % len(SPECIES))
    print("  本机访问  : %s://127.0.0.1:%d" % (scheme, port))
    if scheme == "http":
        print("  手机访问  : http://%s:%d" % (lan_ip(), port))
        print("             （同一 WiFi 下打开，拍照与相册可用；")
        print("               实时取景需 --https，浏览器会提示证书风险，选择继续即可）")
    else:
        print("  手机访问  : https://%s:%d" % (lan_ip(), port))
        print("             （浏览器提示证书不受信任，选择「高级 → 继续访问」）")
    print("  停止服务  : Ctrl + C")
    print("")
    if not API_KEY:
        print("  提示: 复制 .env.example 为 .env 并填入 VISION_API_KEY 后重启，即可启用真实识别。")
        print("")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n服务已停止。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    CFG, API_KEY, MODEL_NAME = {}, "", "qwen-vl-max-latest"
    main()
