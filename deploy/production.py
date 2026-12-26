"""Validate the rendered Compose model before an explicitly requested production start."""
import argparse
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ["docker", "compose", "-f", "docker-compose.yml", "-f", "docker-compose.prod.yml"]


def check():
    # Compose's JSON can contain credentials. Never print it or include it in errors.
    result = subprocess.run([*COMPOSE, "config", "--format", "json"], cwd=ROOT, capture_output=True)
    if result.returncode:
        raise SystemExit("Compose 配置无效，请检查版本、两份环境文件及 POSTGRES_PASSWORD。")
    services = json.loads(result.stdout)["services"]
    backend = services["backend"]
    env = backend["environment"]
    if env.get("ENVIRONMENT") != "production" or env.get("NOTEFLOW_COMPOSE_PROFILE") != "production":
        raise SystemExit("缺少生产覆盖配置。")
    if any(services[name].get("ports") for name in ("backend", "postgres", "redis")):
        raise SystemExit("内部服务不得发布宿主机端口。")
    ports = services["frontend"].get("ports", [])
    if len(ports) != 1 or (ports[0].get("host_ip"), str(ports[0]["published"]), ports[0]["target"]) != ("127.0.0.1", "3000", 80):
        raise SystemExit("前端只能监听 127.0.0.1:3000。")
    if not any(v.get("type") == "volume" and v.get("source") == "attachment_data"
               and v["target"] == env.get("ATTACHMENT_STORAGE_ROOT") and not v.get("read_only")
               for v in backend.get("volumes", [])):
        raise SystemExit("附件目录与持久化卷不匹配。")
    # Reuse the API checks with exactly the container's environment, no host .env fallbacks.
    with TemporaryDirectory() as temp:
        proc = subprocess.run(
            [sys.executable, "-I", "-c", "import runpy,sys; runpy.run_path(sys.argv[1])['cfg'].validate_security()",
             str(ROOT/"server/app/config.py")],
            cwd=temp, env={k: v for k, v in env.items() if v is not None}, capture_output=True,
        )
    if proc.returncode:
        raise SystemExit("后端生产配置无效，请检查 HTTPS 地址、Cookie、签名密钥和数据库凭据。")
    print("生产预检通过。内部端口未发布，前端仅监听本机，附件卷和后端安全配置已检查。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "up"], nargs="?", default="check")
    args = parser.parse_args()
    check()
    if args.action == "up":
        subprocess.run([*COMPOSE, "up", "-d", "--build"], cwd=ROOT, check=True)
