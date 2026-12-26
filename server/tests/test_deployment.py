"""Check disposable Compose fixtures only. Never start services or load real .env files."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

ROOT = Path(__file__).resolve().parents[2]


class DeploymentTest(unittest.TestCase):
    def test_frontend_build_matches_development_node(self):
        node = (ROOT / ".nvmrc").read_text().strip()
        self.assertIn(f"FROM node:{node}-alpine AS build", (ROOT / "Dockerfile").read_text())

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "server/app").mkdir(parents=True)
        for name in ("docker-compose.yml", "docker-compose.prod.yml", "server/app/config.py"):
            shutil.copy(ROOT/name, self.root/name)
        shutil.copytree(ROOT/"deploy", self.root/"deploy")
        self.env = {key: os.environ[key] for key in ("HOME", "PATH", "DOCKER_CONFIG") if key in os.environ}
        self.server = self.root / "server/.env"
        self.server.write_text("ENVIRONMENT=production\nJWT_SECRET=" + "abc9"*12 +
                               "\nAUTH_COOKIE_SECURE=true\nCORS_ORIGIN=https://example.invalid\n"
                               "FRONTEND_BASE_URL=https://example.invalid\n")
        self.dotenv = self.root / ".env"

    def compose(self, production=False):
        if not shutil.which("docker") or subprocess.run(["docker", "compose", "version"], capture_output=True).returncode:
            self.skipTest("requires Docker Compose, no daemon needed")
        command = ["docker", "compose", "-f", "docker-compose.yml"]
        if production:
            command.extend(["-f", "docker-compose.prod.yml"])
        result = subprocess.run([*command, "config", "--format", "json"], cwd=self.root, env=self.env,
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)["services"]

    def validate(self, services):
        env = services["backend"]["environment"]
        return subprocess.run([sys.executable, "-c", "from app.config import cfg; cfg.validate_security()"],
                              cwd=self.root/"server", env={**self.env, **env}, capture_output=True)

    def test_base_cannot_downgrade_production_and_all_ports_are_local(self):
        services = self.compose()
        self.assertEqual(services["backend"]["environment"]["ENVIRONMENT"], "production")
        self.assertNotEqual(self.validate(services).returncode, 0)
        self.server.write_text("ENVIRONMENT=development\n")
        services = self.compose()
        self.assertEqual(self.validate(services).returncode, 0)
        for service in services.values():
            for port in service["ports"]:
                self.assertEqual(port.get("host_ip"), "127.0.0.1")
        self.dotenv.write_text("ENVIRONMENT=production\n")
        self.assertNotEqual(self.validate(self.compose()).returncode, 0)

    def test_production_requires_secrets_and_keeps_attachments(self):
        self.dotenv.write_text("POSTGRES_PASSWORD=noteflow_password\n")
        self.assertNotEqual(self.validate(self.compose(True)).returncode, 0)
        self.dotenv.write_text("POSTGRES_PASSWORD=" + "test9"*8 + "\n")
        services = self.compose(True)
        self.assertEqual(self.validate(services).returncode, 0)
        backend = services["backend"]
        self.assertEqual(backend["environment"]["ENVIRONMENT"], "production")
        self.assertTrue(any(v["source"] == "attachment_data" and v["target"] == "/app/data/attachments"
                            for v in backend["volumes"]))
        for name in ("backend", "redis", "postgres"):
            self.assertFalse(services[name].get("ports"))
        frontend, = services["frontend"]["ports"]
        self.assertEqual((frontend["host_ip"], str(frontend["published"])), ("127.0.0.1", "3000"))
        self.server.write_text(self.server.read_text().replace("abc9"*12, "replace_with_a_long_random_secret"))
        self.assertNotEqual(self.validate(self.compose(True)).returncode, 0)

    def test_preflight_checks_both_files_without_printing_secrets(self):
        self.compose()
        def check():
            return subprocess.run([sys.executable, "deploy/production.py", "check"], cwd=self.root,
                                  env=self.env, text=True, capture_output=True)

        self.assertNotEqual(check().returncode, 0)
        self.dotenv.write_text("POSTGRES_PASSWORD=" + "test9"*8 + "\n")
        ok = check()
        self.assertEqual(ok.returncode, 0, ok.stderr)
        path = self.root / "docker-compose.prod.yml"
        original = path.read_text()
        for fixture in (original.replace("127.0.0.1:3000", "0.0.0.0:3000"),
                        original.replace("attachment_data:/app", "attachment_data:/wrong")):
            path.write_text(fixture)
            bad = check()
            self.assertNotEqual(bad.returncode, 0)
            for marker in ("test9"*8, "abc9"*12):
                self.assertNotIn(marker, ok.stdout + ok.stderr + bad.stdout + bad.stderr)

    def test_build_inputs_exclude_local_state(self):
        for folder in (ROOT, ROOT/"server"):
            dockerfile = (folder/"Dockerfile").read_text()
            self.assertNotIn("COPY . ", dockerfile)
            ignored = (folder/".dockerignore").read_text().splitlines()
            self.assertIn("**", ignored)
            for rule in ("**/.env*", "**/*.log", "**/data", "**/__pycache__"):
                self.assertIn(rule, ignored)

    @unittest.skipUnless(os.environ.get("NOTEFLOW_TEST_BUILD_CONTEXT") == "1", "requires a test Docker daemon")
    def test_docker_filters_local_data_before_copy(self):
        # BuildKit applies the same .dockerignore to this scratch build as to
        # the real build. Use only synthetic files and do not pull any image.
        for folder, required in (
            ("", ["src/store/index.tsx", "package.json", "package-lock.json", "nginx/default.conf.template",
                  "public/sw.js", "index.html", "tsconfig.json", "vite.config.ts"]),
            ("server", ["app/main.py", "app/prompt_templates/versions.json", "requirements.lock",
                        "alembic.ini", "alembic/versions/revision.py"]),
        ):
            context = self.root/"fixture"/(folder or "web")
            output = self.root/"output"/(folder or "web")
            context.mkdir(parents=True)
            shutil.copy(ROOT/folder/".dockerignore", context)
            for name in [*required, "server/.env", ".env", "app/.env", "logs/errors.log", "src/data/x",
                         "data/attachments/private", "app/data/private", "app/debug.log", "server/data/x"]:
                path = context/name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("synthetic")
            subprocess.run(["docker", "build", "--network=none", "--output", "type=local,dest="+str(output),
                            "-f", "-", str(context)], text=True, input="FROM scratch\nCOPY . /\n", check=True)
            self.assertCountEqual([str(f.relative_to(output)) for f in output.rglob("*") if f.is_file()], required)
