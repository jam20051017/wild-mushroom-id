# 识菌 · 野生菌 AI 识别

[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](LICENSE)
[![Python](https://img.shields.io/badge/Python-3.9%2B-3776ab.svg?logo=python&logoColor=white)](https://www.python.org/)
[![PWA](https://img.shields.io/badge/PWA-mobile%20ready-5a0fc8.svg)](https://web.dev/progressive-web-apps/)

> **EN:** A mobile-browser PWA that identifies wild mushrooms from a photo — candidate species, toxicity risk, visible features and look-alike poisonous species.

手机浏览器打开即用的野生菌识别应用。拍一张照片，返回候选物种、毒性风险等级、可见特征与易混淆的毒菌。

> **安全底线：任何 AI 结论都不能作为食用依据。** 中国每年都有误食野生菌致死案例，不认识的菌一律不采、不买、不吃。

---

## 快速开始

```bash
# 1. 启动服务（零依赖，Python 3.9+ 标准库即可）
python server.py

# 2. 电脑打开 http://127.0.0.1:8000
# 3. 手机连同一个 WiFi，打开启动时打印的 http://192.168.x.x:8000
```

Windows 双击 `start.bat` 也可以。手机端可以「添加到主屏幕」，当作 App 使用。

启动后屏幕上会打印本机与局域网访问地址，直接用手机浏览器输入即可。

---

## 启用真实识别（必做）

默认没有 API Key 时运行在**演示模式**：只根据图片的平均色/亮度/纹理给出低置信候选，结论**没有任何鉴定价值**，页面上会有黄色警示条。

配置任意一个「OpenAI 兼容」的视觉模型即可启用真实识别：

```bash
cp .env.example .env
```

编辑 `.env`：

```ini
VISION_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
VISION_API_KEY=sk-xxxxxxxx
VISION_MODEL=qwen-vl-max-latest
```

重启服务。`.env.example` 里还附了智谱 GLM-4V、OpenAI、Kimi 视觉模型的配置示例，改三行就能换。

API Key 只存在服务端，前端永远拿不到。

---

## 手机上的两种拍摄方式

| 方式 | 需要 HTTPS | 说明 |
| --- | --- | --- |
| **拍照识别 / 相册** | 否 | 走系统相机或相册，HTTP 局域网直连即可用，**推荐** |
| **实时取景** | 是 | 浏览器内取景框 + 快门。非安全上下文下浏览器禁用摄像头 |

需要实时取景时用 HTTPS 启动：

```bash
python server.py --https
```

会自动用 openssl 生成本地自签名证书（`certs/`），手机首次访问会提示「不安全」，选「高级 → 继续访问」即可。iOS 建议只在测试时使用。

---

## 目录结构

```
菌类识别/
├─ server.py              零依赖后端：静态托管 + 识别代理 + 安全降级
├─ data/species.json      24 种常见野生菌知识库（毒性、毒素、相似种）
├─ web/
│  ├─ index.html          页面结构
│  ├─ styles.css          视觉系统（浅色/深色自适应）
│  ├─ app.js              拍照、压缩、特征提取、结果渲染、历史记录
│  ├─ sw.js               Service Worker（离线外壳）
│  ├─ manifest.webmanifest
│  └─ icons/
├─ .env.example
├─ start.bat / start.sh
└─ README.md
```

---

## 设计要点

**安全优先的判定链**（借鉴 `xtnntn/mushroom` 的三级阈值思路并加强）：

1. 模型输出必须包含 `confidence`，服务端做二次校验
2. `safety = edible` 但 `confidence < 0.78` → 强制降级为 `caution`，并在界面标注「保守判定」
3. `confidence < 0.45` → 一律降为 `unknown`，不允许给出任何可食性结论
4. 相似种列表里出现剧毒种类时，界面强制弹出红色警告
5. 无论结论如何，界面底部固定显示安全底线提示

**移动端优先的工程取舍**（借鉴 `leaf-and-gill` 的移动端思路）：

- `input[capture]` 唤起系统相机，绕开 `getUserMedia` 的 HTTPS 限制，这是手机端最可靠的主路径
- 前端就地把图片压到 1280px 长边，单次上传通常在 150–400 KB，弱网也能用
- 识别结果与缩略图只写 `localStorage`，不上传服务器、不留痕
- 零构建、零 npm 依赖，改完刷新即生效

---

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 返回当前引擎（`vision` / `demo`）、模型名、知识库规模 |
| POST | `/api/identify` | 请求体 `{ image, stats }`，返回结构化鉴定结果 |

`/api/identify` 返回字段：

```json
{
  "ok": true,
  "engine": "vision",
  "model": "qwen-vl-max-latest",
  "is_fungus": true,
  "name_cn": "致命鹅膏",
  "name_latin": "Amanita exitialis",
  "confidence": 0.86,
  "safety": "deadly",
  "safety_degraded": false,
  "edibility": "剧毒。约 50 克鲜菌即可致成人死亡。",
  "toxin": "鹅膏毒肽（amatoxin）",
  "features": ["通体纯白", "菌柄上部有明显白色菌环"],
  "habitat": "广东、广西、云南等地阔叶林中",
  "lookalikes": [{ "name_cn": "白色鸡枞菌", "name_latin": "", "risk": "外观高度相似" }],
  "lookalike_danger": true,
  "image_quality": "good",
  "advice": "立即停止处理，不要食用。",
  "elapsed_ms": 2140
}
```

---

## 扩展方向

- **换成本地离线模型**：把 `leaf-and-gill` 的 BioCLIP 2 ONNX + WebGPU 方案接进来，手机断网也能识别，代价是首次下载约 600 MB
- **多图融合**：要求用户补拍菌褶与菌柄基部，多张图一起送模型，能显著降低把剧毒鹅膏认成鸡枞的概率
- **接入专业识别服务**：iNaturalist Computer Vision API（需申请 token）对物种粒度更准，可作为第二意见交叉验证
- **知识库扩充**：往 `data/species.json` 里加条目即可，服务端会按拉丁名/别名自动匹配补全毒素、特征、相似种

---

## 免责声明

本项目为技术演示，不提供任何形式的食用建议或安全保证。模型会出错，且错误可能致命。因使用本工具产生的任何后果，作者不承担责任。


---

## ⭐ 支持这个项目

如果它帮你省下了时间，欢迎点个 **Star**，也欢迎提 Issue 或 PR —— 这能让更多需要它的人看到。

- License: [MIT](./LICENSE)
