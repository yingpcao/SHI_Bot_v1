#!/usr/bin/env python3
"""
A股估值报告 Google Drive 自动下载工具

功能：
- 连接指定 Google Drive 文件夹（默认指向“估值报告”目录）
- 自动识别并默认一并下载最新一期的三类标准化文件：
    1. 估值报告-<股票名>-<YYYY-MM-DD>.md
    2. 估值基准报告-<股票名>-<代码>.<市场>-<YYYY-MM-DD>.md
    3. VALUATION_BASELINE-<股票名>-<代码>.<市场>-<YYYY-MM-DD>.json
- 自动建立“股票代码 <-> 股票名称”双向映射：
    即使《估值报告》文件名中不含股票代码，输入股票代码（如 002050 或 002050.SZ）
    也能自动关联并同时下载最新一期的《估值报告》《估值基准报告》及基准 JSON。
- 支持两种后端：
    1. Google Drive API（默认，仅申请只读权限 drive.readonly）
    2. rclone（可选，免配置 Google Cloud OAuth）

快速开始（Google Drive API 模式）：
    pip install google-api-python-client google-auth-httplib2 google-auth-oauthlib
    # 将从 Google Cloud Console 下载的 OAuth 桌面端凭证保存为同目录下的 credentials.json
    python download_valuation_reports.py              # 进入交互模式
    python download_valuation_reports.py 002050       # 按代码下载最新全套报告（含基准JSON）
    python download_valuation_reports.py 三花智控 平安银行 -o ./my_reports

快速开始（rclone 模式，无需 credentials.json）：
    # 先安装 rclone 并执行 `rclone config` 配置名为 gdrive 的远程盘
    python download_valuation_reports.py --backend rclone --rclone-remote gdrive 002050

Shi 宿主使用 --baseline-index 和 --baseline-file。两者仅复用已有授权，
不弹出登录页，不进入交互流程，也不在本地写报告。
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

DEFAULT_FOLDER_ID = "1e_N3FLhFw3TDrktMbDqcbfxTPTOXY6CF"
DEFAULT_OUTPUT_DIR = "./valuation_reports"
SCRIPT_DIR = Path(__file__).resolve().parent
MAX_BASELINE_BYTES = 1024 * 1024
SCOPES = ["https://www.googleapis.com/auth/drive.readonly"]

# 标准化文件名匹配规则
REPORT_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    (
        "report",
        re.compile(
            r"^估值报告-(?P<name>.+?)-(?P<date>\d{4}-\d{2}-\d{2})\.md$",
            re.IGNORECASE,
        ),
    ),
    (
        "baseline",
        re.compile(
            r"^估值基准报告-(?P<name>.+?)-(?P<code>\d{6}(?:\.[A-Za-z]{2})?)-(?P<date>\d{4}-\d{2}-\d{2})\.md$",
            re.IGNORECASE,
        ),
    ),
    (
        "baseline_json",
        re.compile(
            r"^VALUATION_BASELINE-(?P<name>.+?)-(?P<code>\d{6}(?:\.[A-Za-z]{2})?)-(?P<date>\d{4}-\d{2}-\d{2})\.json$",
            re.IGNORECASE,
        ),
    ),
)

KIND_LABELS = {
    "report": "估值报告",
    "baseline": "估值基准报告",
    "baseline_json": "基准JSON",
}


@dataclass(frozen=True)
class ReportFile:
    file_id: str
    filename: str
    kind: str  # "report" | "baseline" | "baseline_json"
    stock_name: str
    stock_code: Optional[str]  # e.g. "002050.SZ"
    date: str  # "YYYY-MM-DD"
    modified_time: str = ""
    size: Optional[int] = None
    md5: Optional[str] = None

    @property
    def short_code(self) -> Optional[str]:
        if not self.stock_code:
            return None
        return self.stock_code.split(".")[0]


@dataclass
class StockEntry:
    name: str
    codes: set[str] = field(default_factory=set)
    files: List[ReportFile] = field(default_factory=list)

    @property
    def primary_code(self) -> str:
        if not self.codes:
            return "-"
        return sorted(self.codes)[0]

    def latest_files(
        self,
        kinds: Sequence[str],
        all_dates: bool = False,
    ) -> List[ReportFile]:
        selected: List[ReportFile] = []
        for kind in kinds:
            candidates = [f for f in self.files if f.kind == kind]
            if not candidates:
                continue
            candidates.sort(
                key=lambda f: (f.date, f.modified_time, f.filename),
                reverse=True,
            )
            if all_dates:
                selected.extend(candidates)
            else:
                selected.append(candidates[0])
        return selected


def parse_report_filename(
    file_id: str,
    filename: str,
    modified_time: str = "",
    size: Optional[int] = None,
    md5: Optional[str] = None,
) -> Optional[ReportFile]:
    if re.search(r'[\\/:*?"<>|\x00-\x1f]', filename):
        return None
    for kind, pattern in REPORT_PATTERNS:
        m = pattern.match(filename.strip())
        if m:
            raw_code = m.groupdict().get("code")
            norm_code = raw_code.upper() if raw_code else None
            return ReportFile(
                file_id=file_id,
                filename=filename,
                kind=kind,
                stock_name=m.group("name").strip(),
                stock_code=norm_code,
                date=m.group("date"),
                modified_time=modified_time or "",
                size=size,
                md5=md5,
            )
    return None


class ReportCatalog:
    """对目录内文件建立股票名与股票代码的双向索引。"""

    def __init__(self, files: Iterable[ReportFile]) -> None:
        self.stocks: Dict[str, StockEntry] = {}
        self.code_to_name: Dict[str, str] = {}

        for rf in files:
            entry = self.stocks.setdefault(rf.stock_name, StockEntry(name=rf.stock_name))
            entry.files.append(rf)
            if rf.stock_code:
                entry.codes.add(rf.stock_code)
                self.code_to_name[rf.stock_code.upper()] = rf.stock_name
                if rf.short_code:
                    self.code_to_name[rf.short_code] = rf.stock_name

    def search(self, query: str) -> List[StockEntry]:
        q = query.strip()
        if not q:
            return []

        q_upper = q.upper()

        # 1. 精确匹配代码（如 002050 或 002050.SZ）
        if q_upper in self.code_to_name:
            return [self.stocks[self.code_to_name[q_upper]]]

        # 兼容带前缀的写法，如 sz002050 / sh600584
        digits_match = re.fullmatch(r"(?:SH|SZ|BJ)?(\d{6})", q_upper)
        if digits_match and digits_match.group(1) in self.code_to_name:
            return [self.stocks[self.code_to_name[digits_match.group(1)]]]

        # 2. 精确匹配股票名
        if q in self.stocks:
            return [self.stocks[q]]

        # 3. 模糊匹配（名称包含或代码前缀包含）
        matches: List[StockEntry] = []
        q_lower = q.lower()
        for name, entry in sorted(self.stocks.items()):
            if q_lower in name.lower():
                matches.append(entry)
                continue
            if any(q_upper in code for code in entry.codes):
                matches.append(entry)
        return matches

    def all_stocks(self) -> List[StockEntry]:
        return sorted(self.stocks.values(), key=lambda s: (s.primary_code, s.name))


# ==================== Google Drive API 后端 ====================


class GoogleDriveApiBackend:
    def __init__(
        self,
        folder_id: str,
        credentials_path: Path,
        token_path: Path,
        interactive: bool = True,
    ) -> None:
        self.folder_id = folder_id
        self.credentials_path = credentials_path
        self.token_path = token_path
        self.interactive = interactive
        self._service = None

    def _get_service(self):
        if self._service is not None:
            return self._service

        try:
            from google.auth.transport.requests import Request
            from google.oauth2.credentials import Credentials
            from google_auth_oauthlib.flow import InstalledAppFlow
            from googleapiclient.discovery import build
        except ImportError as exc:
            raise RuntimeError(
                "缺少 Google Drive API 依赖，请先安装：\n"
                "  pip install google-api-python-client google-auth-httplib2 google-auth-oauthlib"
            ) from exc

        creds = None
        if self.token_path.exists():
            creds = Credentials.from_authorized_user_file(str(self.token_path), SCOPES)

        if not creds or not creds.valid:
            if creds and creds.expired and creds.refresh_token:
                creds.refresh(Request())
            else:
                if not self.interactive:
                    raise RuntimeError("请先手动运行 --list 完成 Google Drive 授权。")
                if not self.credentials_path.exists():
                    raise RuntimeError(
                        f"未找到 OAuth 凭证文件：{self.credentials_path}\n"
                        "请前往 Google Cloud Console 启用 Google Drive API，"
                        "创建“桌面应用 (Desktop app)”OAuth 客户端并下载为 credentials.json。\n"
                        "（或者改用 rclone 后端：--backend rclone --rclone-remote gdrive）"
                    )
                flow = InstalledAppFlow.from_client_secrets_file(
                    str(self.credentials_path), SCOPES
                )
                creds = flow.run_local_server(port=0)
            self.token_path.parent.mkdir(parents=True, exist_ok=True)
            # 多个入口可能同时刷新授权，避免其他进程读到半份 JSON。
            tmp = tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self.token_path.parent,
                prefix=self.token_path.name + ".", suffix=".tmp", delete=False,
            )
            try:
                with tmp:
                    tmp.write(creds.to_json())
                os.replace(tmp.name, self.token_path)
            finally:
                Path(tmp.name).unlink(missing_ok=True)

        self._service = build("drive", "v3", credentials=creds)
        return self._service

    def list_reports(self, baselines_only: bool = False) -> List[ReportFile]:
        service = self._get_service()
        query = f"'{self.folder_id}' in parents and trashed = false"
        if baselines_only:
            query += " and name contains 'VALUATION_BASELINE-'"
        page_token: Optional[str] = None
        results: List[ReportFile] = []

        while True:
            resp = (
                service.files()
                .list(
                    q=query,
                    spaces="drive",
                    fields="nextPageToken, files(id, name, modifiedTime, size, md5Checksum)",
                    pageSize=1000,
                    pageToken=page_token,
                    supportsAllDrives=True,
                    includeItemsFromAllDrives=True,
                )
                .execute()
            )
            for item in resp.get("files", []):
                size_raw = item.get("size")
                rf = parse_report_filename(
                    file_id=item["id"],
                    filename=item["name"],
                    modified_time=item.get("modifiedTime", ""),
                    size=int(size_raw) if size_raw is not None else None,
                    md5=item.get("md5Checksum"),
                )
                if rf:
                    results.append(rf)

            page_token = resp.get("nextPageToken")
            if not page_token:
                break

        return results

    def read_baseline(self, file_id: str) -> bytes:
        from googleapiclient.http import MediaIoBaseDownload

        files = self._get_service().files()
        # 索引有缓存。下载前确认文件仍属于指定报告目录，防止读取已移走的文件。
        meta = files.get(
            fileId=file_id, fields="name,parents,trashed,size", supportsAllDrives=True
        ).execute()
        report = parse_report_filename(file_id, meta["name"])
        if (meta.get("trashed") or self.folder_id not in meta.get("parents", [])
                or not report or report.kind != "baseline_json"
                or not 0 < int(meta.get("size", 0)) <= MAX_BASELINE_BYTES):
            raise ValueError("无效的基准文件")
        request = files.get_media(fileId=file_id, supportsAllDrives=True)
        data = io.BytesIO()
        downloader = MediaIoBaseDownload(data, request, chunksize=MAX_BASELINE_BYTES + 1)
        _, done = downloader.next_chunk()
        if not done or data.tell() > MAX_BASELINE_BYTES:
            raise ValueError("基准 JSON 过大")
        return data.getvalue()

    def download(self, report: ReportFile, dest_path: Path) -> Path:
        from googleapiclient.http import MediaIoBaseDownload

        service = self._get_service()
        request = service.files().get_media(
            fileId=report.file_id, supportsAllDrives=True
        )
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        with io.FileIO(dest_path, "wb") as fh:
            downloader = MediaIoBaseDownload(fh, request)
            done = False
            while not done:
                _, done = downloader.next_chunk()
        return dest_path


# ==================== rclone 后端（可选免 OAuth 方案） ====================


class RcloneBackend:
    def __init__(self, folder_id: str, remote_name: str) -> None:
        self.folder_id = folder_id
        self.remote_name = remote_name.rstrip(":")

    def _run_rclone(self, args: List[str]) -> str:
        cmd = [
            "rclone",
            *args,
            f"--drive-root-folder-id={self.folder_id}",
        ]
        try:
            proc = subprocess.run(
                cmd,
                check=True,
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            return proc.stdout
        except FileNotFoundError as exc:
            raise RuntimeError(
                "未检测到 rclone 命令，请先安装 rclone（https://rclone.org/downloads/）"
                "并运行 `rclone config` 添加 Google Drive 远程盘。"
            ) from exc
        except subprocess.CalledProcessError as exc:
            raise RuntimeError(f"rclone 执行失败：{exc.stderr.strip()}") from exc

    def list_reports(self) -> List[ReportFile]:
        out = self._run_rclone(["lsjson", f"{self.remote_name}:", "--files-only"])
        items = json.loads(out or "[]")
        results: List[ReportFile] = []
        for item in items:
            rf = parse_report_filename(
                file_id=item.get("ID", item["Name"]),
                filename=item["Name"],
                modified_time=item.get("ModTime", ""),
                size=item.get("Size"),
            )
            if rf:
                results.append(rf)
        return results

    def download(self, report: ReportFile, dest_path: Path) -> Path:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        self._run_rclone(
            [
                "copyto",
                f"{self.remote_name}:{report.filename}",
                str(dest_path),
            ]
        )
        return dest_path


# ==================== 下载与交互逻辑 ====================


def resolve_kinds(
    report_type: str,
    include_json: bool = False,
    no_json: bool = False,
) -> List[str]:
    if report_type == "report":
        kinds = ["report"]
    elif report_type == "baseline":
        kinds = ["baseline"]
    elif report_type == "json":
        kinds = ["baseline_json"]
    elif report_type in {"md", "both"}:
        kinds = ["report", "baseline"]
    else:  # "all"（默认）
        kinds = ["report", "baseline", "baseline_json"]

    if include_json and "baseline_json" not in kinds:
        kinds.append("baseline_json")
    if no_json and "baseline_json" in kinds:
        kinds.remove("baseline_json")
    return kinds


def format_size(size: Optional[int]) -> str:
    if size is None:
        return ""
    if size < 1024:
        return f"{size} B"
    return f"{size / 1024:.1f} KB"


def download_for_stock(
    backend,
    stock: StockEntry,
    output_dir: Path,
    kinds: Sequence[str],
    all_dates: bool = False,
    overwrite: bool = True,
) -> List[Path]:
    targets = stock.latest_files(kinds=kinds, all_dates=all_dates)
    if not targets:
        print(f"  [跳过] {stock.name} ({stock.primary_code}) 没有符合类型的文件。")
        return []

    downloaded: List[Path] = []
    for rf in targets:
        dest = output_dir / rf.filename
        if dest.exists() and not overwrite:
            print(f"  [已存在] {dest}")
            downloaded.append(dest)
            continue

        label = KIND_LABELS.get(rf.kind, rf.kind)
        size_str = f" ({format_size(rf.size)})" if rf.size is not None else ""
        print(f"  ↓ 正在下载 [{label} | {rf.date}] {rf.filename}{size_str} ...")
        backend.download(rf, dest)
        print(f"  ✓ 已保存：{dest.resolve()}")
        downloaded.append(dest)

    return downloaded


def handle_query(
    query: str,
    catalog: ReportCatalog,
    backend,
    output_dir: Path,
    kinds: Sequence[str],
    all_dates: bool,
    interactive: bool,
) -> None:
    matches = catalog.search(query)
    if not matches:
        print(f"未找到与“{query}”匹配的股票报告。")
        return

    chosen: List[StockEntry] = matches
    if len(matches) > 1:
        print(f"“{query}”匹配到 {len(matches)} 只股票：")
        for idx, entry in enumerate(matches, start=1):
            latest_dates = sorted({f.date for f in entry.files}, reverse=True)
            latest_str = latest_dates[0] if latest_dates else "-"
            print(f"  {idx}. {entry.name} ({entry.primary_code})  最新日期: {latest_str}")

        if interactive:
            raw = input("请输入序号选择（多个用逗号分隔，输入 a 下载全部，回车取消）：").strip()
            if not raw:
                return
            if raw.lower() != "a":
                chosen = []
                for part in re.split(r"[,，\s]+", raw):
                    if part.isdigit():
                        i = int(part)
                        if 1 <= i <= len(matches):
                            chosen.append(matches[i - 1])
                if not chosen:
                    print("未选择有效序号，已取消。")
                    return
        else:
            print("提示：命令行模式下如需精确指定，请输入完整股票代码或名称；本次将下载全部匹配项。")

    for stock in chosen:
        print(f"\n==> {stock.name} ({stock.primary_code})")
        download_for_stock(
            backend=backend,
            stock=stock,
            output_dir=output_dir,
            kinds=kinds,
            all_dates=all_dates,
        )


def print_stock_list(catalog: ReportCatalog) -> None:
    stocks = catalog.all_stocks()
    if not stocks:
        print("目录中暂未发现符合命名规范的估值报告。")
        return
    print(f"\n共索引到 {len(stocks)} 只股票：")
    for entry in stocks:
        dates = sorted({f.date for f in entry.files}, reverse=True)
        latest = dates[0] if dates else "-"
        kinds = sorted({KIND_LABELS.get(f.kind, f.kind) for f in entry.files})
        print(f"  {entry.primary_code:<10}  {entry.name:<10}  最新: {latest}  [{', '.join(kinds)}]")
    print()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="从 Google Drive“估值报告”目录按股票名或代码下载最新一期报告（估值报告 + 估值基准报告 + 基准JSON）。"
    )
    machine = parser.add_mutually_exclusive_group()
    machine.add_argument("--baseline-index", action="store_true", help="Shi 内部接口，输出基准 JSON 索引")
    machine.add_argument("--baseline-file", metavar="ID", help="Shi 内部接口，按索引 ID 输出一个基准 JSON")
    parser.add_argument(
        "queries",
        nargs="*",
        help="股票名称或代码（支持多个，如：002050 平安银行）；留空则进入交互模式。",
    )
    parser.add_argument(
        "-o",
        "--output",
        default=DEFAULT_OUTPUT_DIR,
        help=f"本地保存目录（默认：{DEFAULT_OUTPUT_DIR}）",
    )
    parser.add_argument(
        "--folder-id",
        default=os.environ.get("GDRIVE_FOLDER_ID", DEFAULT_FOLDER_ID),
        help=f"Google Drive 目录 ID（默认：{DEFAULT_FOLDER_ID}）",
    )
    parser.add_argument(
        "--type",
        choices=["all", "md", "both", "report", "baseline", "json"],
        default="all",
        help="下载类型：all=估值报告+基准报告+基准JSON（默认），md=仅两份Markdown报告，report=仅估值报告，baseline=仅基准报告，json=仅基准JSON",
    )
    parser.add_argument(
        "--include-json",
        action="store_true",
        help="兼容参数：强制包含 VALUATION_BASELINE-*.json（默认已包含）",
    )
    parser.add_argument(
        "--no-json",
        action="store_true",
        help="跳过 VALUATION_BASELINE-*.json，仅下载 Markdown 报告",
    )
    parser.add_argument(
        "--all-dates",
        action="store_true",
        help="下载该股票所有历史日期的报告（默认仅下载最新一期）",
    )
    parser.add_argument(
        "--list",
        action="store_true",
        dest="list_only",
        help="仅列出目录中所有可下载的股票及最新日期",
    )
    parser.add_argument(
        "--backend",
        choices=["google-api", "rclone"],
        default="google-api",
        help="云盘连接方式：google-api（默认）或 rclone",
    )
    parser.add_argument(
        "--credentials",
        default=SCRIPT_DIR / "credentials.json",
        help="Google OAuth 客户端凭证路径（默认位于脚本目录）",
    )
    parser.add_argument(
        "--token",
        default=SCRIPT_DIR / "token.json",
        help="OAuth 登录态缓存路径（默认位于脚本目录）",
    )
    parser.add_argument(
        "--rclone-remote",
        default="gdrive",
        help="使用 rclone 后端时的远程盘名称（默认：gdrive）",
    )
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    machine = args.baseline_index or args.baseline_file is not None
    if machine and (args.backend != "google-api" or args.queries or args.list_only):
        parser.error("Shi 接口仅使用 Google Drive API，不能与普通查询混用。")
    if args.backend == "rclone":
        backend = RcloneBackend(
            folder_id=args.folder_id,
            remote_name=args.rclone_remote,
        )
    else:
        backend = GoogleDriveApiBackend(
            folder_id=args.folder_id,
            credentials_path=Path(args.credentials),
            token_path=Path(args.token),
            interactive=not machine,
        )

    if machine:
        try:
            if args.baseline_index:
                files = backend.list_reports(baselines_only=True)
                print(json.dumps([
                    {"id": f.file_id, "name": f.filename, "modified": f.modified_time, "md5": f.md5}
                    for f in files if f.kind == "baseline_json"
                    and f.size is not None and 0 < f.size <= MAX_BASELINE_BYTES
                ]))
            else:
                if not re.fullmatch(r"[A-Za-z0-9_-]+", args.baseline_file):
                    parser.error("无效的文件 ID")
                sys.stdout.buffer.write(backend.read_baseline(args.baseline_file))
            return 0
        except Exception as exc:
            # 不输出 OAuth 返回内容、云盘路径或文件正文。
            print(type(exc).__name__, file=sys.stderr)
            return 1

    print("正在连接 Google Drive 并索引“估值报告”目录...")
    try:
        files = backend.list_reports()
    except Exception as exc:
        print(f"\n错误：{exc}", file=sys.stderr)
        return 1

    catalog = ReportCatalog(files)
    print(f"索引完成：共 {len(files)} 个报告文件，覆盖 {len(catalog.stocks)} 只股票。")

    if args.list_only:
        print_stock_list(catalog)
        return 0

    output_dir = Path(args.output)
    kinds = resolve_kinds(
        args.type,
        include_json=args.include_json,
        no_json=args.no_json,
    )

    # 命令行直接下载模式
    if args.queries:
        for q in args.queries:
            handle_query(
                query=q,
                catalog=catalog,
                backend=backend,
                output_dir=output_dir,
                kinds=kinds,
                all_dates=args.all_dates,
                interactive=False,
            )
        return 0

    # 交互模式
    print(
        "\n进入交互模式（输入股票名或代码即可下载最新一期全套报告，多个用空格/逗号分隔；"
        "输入 list 查看全部股票，refresh 刷新目录，q 退出）"
    )
    while True:
        try:
            raw = input("\n请输入股票名或代码 > ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\n已退出。")
            return 0

        if not raw:
            continue
        if raw.lower() in {"q", "quit", "exit"}:
            print("已退出。")
            return 0
        if raw.lower() == "list":
            print_stock_list(catalog)
            continue
        if raw.lower() == "refresh":
            print("正在刷新云盘目录...")
            files = backend.list_reports()
            catalog = ReportCatalog(files)
            print(f"刷新完成：共 {len(files)} 个文件，{len(catalog.stocks)} 只股票。")
            continue

        tokens = [t for t in re.split(r"[,，\s]+", raw) if t]
        for token in tokens:
            handle_query(
                query=token,
                catalog=catalog,
                backend=backend,
                output_dir=output_dir,
                kinds=kinds,
                all_dates=args.all_dates,
                interactive=True,
            )


if __name__ == "__main__":
    raise SystemExit(main())
