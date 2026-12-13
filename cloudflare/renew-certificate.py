#!/usr/bin/env python3
"""Renew the PC Quest certificate and publish a complete PKCS#12 identity."""

import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile


def run(args, failure, timeout=30):
    result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout)
    if result.returncode:
        raise RuntimeError(failure)


def install_identity(trusted, certificates, hostname):
    certificate = certificates / f"{hostname}.crt"
    chain = certificates / f"{hostname}.issuer.crt"
    fingerprint = hashlib.sha256(certificate.read_bytes() + chain.read_bytes()).hexdigest()
    marker = trusted / "identity.sha256"
    identity = trusted / "identity.p12"
    if identity.is_file() and marker.is_file():
        package_hash = hashlib.sha256(identity.read_bytes()).hexdigest()
        if marker.read_text() == f"{fingerprint}\n{package_hash}":
            return

    with tempfile.TemporaryDirectory(prefix=".renew-", dir=trusted) as temp:
        staging = Path(temp)
        leaf = staging / "leaf.pem"
        package = staging / "identity.p12"
        run(["/usr/bin/openssl", "x509", "-in", certificate, "-out", leaf],
            "Не удалось прочитать новый сертификат.")
        run(["/usr/bin/security", "verify-cert", "-q", "-L", "-p", "ssl", "-n", hostname,
             "-c", leaf, "-c", chain], "Не удалось проверить имя и цепочку нового сертификата.")
        run(["/usr/bin/openssl", "pkcs12", "-export", "-inkey", certificates / f"{hostname}.key",
             "-in", leaf, "-certfile", chain, "-out", package, "-passout", f"file:{trusted / 'password'}"],
            "Не удалось упаковать сертификат и закрытый ключ.")
        package.chmod(0o600)
        package_hash = hashlib.sha256(package.read_bytes()).hexdigest()
        (staging / "identity.sha256").write_text(f"{fingerprint}\n{package_hash}")
        os.replace(package, identity)
        os.replace(staging / "identity.sha256", marker)
    print("Сертификат QuestDrop установлен.", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lego", required=True)
    parser.add_argument("--email", required=True)
    args = parser.parse_args()
    os.umask(0o077)
    support = Path.home() / "Library/Application Support/QuestDrop"
    trusted = support / "TrustedTLS"
    pc_quest = support / "PCQuest"
    try:
        with (pc_quest / "certificate-renewal.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return

            hostname = (trusted / "hostname").read_text().strip()
            if not re.fullmatch(r"mac-[a-hj-np-z2-9]{6}\.pc-quest\.stream", hostname):
                raise RuntimeError("Некорректное имя регистрации PC Quest.")
            key = (pc_quest / "certificate-renewal.key").read_bytes()
            if len(key) != 32:
                raise RuntimeError("Некорректный ключ продления PC Quest.")
            acme = pc_quest / "acme"
            env = {
                "HOME": str(Path.home()), "PATH": "/usr/bin:/bin",
                "HTTPREQ_ENDPOINT": "https://pc-quest.stream/api/v1/acme",
                "HTTPREQ_USERNAME": "pc-quest", "HTTPREQ_PASSWORD": key.hex(),
                "HTTPREQ_PROPAGATION_TIMEOUT": "300",
            }
            completed = subprocess.run(
                [args.lego, "--log.level", "error", "run", "--path", acme, "--email", args.email,
                 "--server", "letsencrypt", "--domains", hostname, "--dns", "httpreq", "--key-type", "rsa2048"],
                env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                timeout=1800,
            )
            if completed.returncode:
                raise RuntimeError("Проверка или продление в Let’s Encrypt завершились ошибкой.")
            install_identity(trusted, acme / "certificates", hostname)
    except OSError:
        raise SystemExit("Не удалось прочитать или обновить файлы сертификата QuestDrop.") from None
    except subprocess.TimeoutExpired:
        raise SystemExit("Истекло время ожидания продления сертификата QuestDrop.") from None
    except RuntimeError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
