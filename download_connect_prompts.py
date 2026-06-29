#!/usr/bin/env python3
"""
Download all Amazon Connect prompt audio files via the AWS API.

Requires:
  pip install boto3 requests
  AWS credentials configured (aws configure, env vars, or SSO)

Example:
  python download_connect_prompts.py \\
    --instance-id 12345678-1234-1234-1234-123456789012 \\
    --region us-east-1 \\
    --output-dir ./connect-prompts
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

try:
    import boto3
    import requests
except ImportError:
    print("Install dependencies: pip install boto3 requests", file=sys.stderr)
    sys.exit(1)


def sanitize_filename(name: str) -> str:
    name = re.sub(r'[<>:"/\\|?*]', "_", name.strip())
    return name or "prompt"


def extension_from_url(url: str, default: str = ".wav") -> str:
    path = unquote(urlparse(url).path)
    suffix = Path(path).suffix.lower()
    if suffix in {".wav", ".mp3", ".ogg", ".m4a"}:
        return suffix
    return default


def list_all_prompts(client, instance_id: str) -> list[dict]:
    prompts: list[dict] = []
    token = None
    while True:
        kwargs = {"InstanceId": instance_id, "MaxResults": 100}
        if token:
            kwargs["NextToken"] = token
        response = client.list_prompts(**kwargs)
        prompts.extend(response.get("PromptSummaryList", []))
        token = response.get("NextToken")
        if not token:
            break
    return prompts


def download_prompt(client, instance_id: str, prompt: dict, output_dir: Path) -> Path:
    prompt_id = prompt["Id"]
    name = sanitize_filename(prompt.get("Name", prompt_id))
    file_response = client.get_prompt_file(InstanceId=instance_id, PromptId=prompt_id)
    url = file_response["PromptPresignedUrl"]
    ext = extension_from_url(url)
    if not name.lower().endswith(ext):
        filename = f"{name}{ext}"
    else:
        filename = name
    dest = output_dir / filename

    with requests.get(url, stream=True, timeout=120) as resp:
        resp.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in resp.iter_content(chunk_size=65536):
                if chunk:
                    f.write(chunk)
    return dest


def main() -> int:
    parser = argparse.ArgumentParser(description="Download Amazon Connect prompts")
    parser.add_argument("--instance-id", required=True, help="Connect instance ID (from console URL or ARN)")
    parser.add_argument("--region", default="us-east-1", help="AWS region (default: us-east-1)")
    parser.add_argument("--profile", help="AWS CLI profile name")
    parser.add_argument("--output-dir", default="./connect-prompts", help="Folder for downloaded files")
    parser.add_argument("--names", nargs="*", help="Optional: only download prompts with these names")
    args = parser.parse_args()

    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    client = session.client("connect")

    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)

    prompts = list_all_prompts(client, args.instance_id)
    if args.names:
        wanted = {n.lower() for n in args.names}
        prompts = [p for p in prompts if p.get("Name", "").lower() in wanted]

    if not prompts:
        print("No prompts found.", file=sys.stderr)
        return 1

    print(f"Downloading {len(prompts)} prompt(s) to {output_dir}")
    for i, prompt in enumerate(prompts, 1):
        name = prompt.get("Name", prompt["Id"])
        print(f"[{i}/{len(prompts)}] {name}")
        try:
            path = download_prompt(client, args.instance_id, prompt, output_dir)
            print(f"  -> {path.name}")
        except Exception as exc:
            print(f"  FAILED: {exc}", file=sys.stderr)

    print("Done.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
