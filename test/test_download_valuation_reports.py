"""Google Drive 适配器离线测试。使用脚本的 Python 依赖，不读取本机凭据。"""
import io
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from scripts import download_valuation_reports as reports


NAME = "VALUATION_BASELINE-雷赛智能-002979.SZ-2026-12-16.json"


class DriveBaselineTests(unittest.TestCase):
    def test_index_pages_only_contain_matching_json(self):
        service = Mock()
        listing = service.files.return_value.list
        listing.return_value.execute.side_effect = [
            {"files": [
                {"id": "md", "name": "估值报告-雷赛智能-2026-12-16.md", "size": "100"},
                {"id": "unsafe", "name": NAME.replace("雷赛智能", "../file"), "size": "10"},
                {"id": "large", "name": NAME, "size": str(reports.MAX_BASELINE_BYTES + 1)},
            ], "nextPageToken": "next"},
            {"files": [{"id": "ok", "name": NAME, "size": "512", "md5Checksum": "abc"}]},
        ]
        with patch.object(reports.GoogleDriveApiBackend, "_get_service", return_value=service), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(reports.main(["--baseline-index", "--folder-id", "folder"]), 0)
        self.assertEqual(json.loads(out.getvalue()), [
            {"id": "ok", "name": NAME, "modified": "", "md5": "abc"}
        ])
        self.assertIn("'folder' in parents", listing.call_args.kwargs["q"])
        self.assertEqual(listing.call_args.kwargs["pageToken"], "next")
        service.files.return_value.get_media.assert_not_called()

    def test_missing_token_never_triggers_login_or_prompts(self):
        with tempfile.TemporaryDirectory() as root, \
                patch("google_auth_oauthlib.flow.InstalledAppFlow.from_client_secrets_file") as oauth, \
                redirect_stderr(io.StringIO()) as err:
            client = Path(root, "client.json")
            client.write_text("{}", encoding="utf8")
            result = reports.main(["--baseline-index", "--credentials", str(client),
                                   "--token", str(Path(root, "missing.json"))])
        self.assertEqual(result, 1)
        oauth.assert_not_called()
        self.assertEqual(err.getvalue().strip(), "RuntimeError")

    def test_download_rechecks_folder_and_type_before_reading_content(self):
        backend = reports.GoogleDriveApiBackend("folder", Path("unused"), Path("unused"), interactive=False)
        backend._service = Mock()
        files = backend._service.files.return_value
        for change in [{"parents": ["moved"]}, {"trashed": True}, {"name": "token.json"},
                       {"size": str(reports.MAX_BASELINE_BYTES + 1)}]:
            files.get.return_value.execute.return_value = {
                "name": NAME, "parents": ["folder"], "size": "100", **change,
            }
            with self.assertRaises(ValueError):
                backend.read_baseline("id")
        files.get_media.assert_not_called()
