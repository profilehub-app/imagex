import json
import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

import httpx


_spec = spec_from_file_location(
    "ollama_rule_fallback",
    Path(__file__).resolve().parents[1] / "src/scout/ollama_rule_fallback.py",
)
_module = module_from_spec(_spec)
_spec.loader.exec_module(_module)
OllamaRuleFallback = _module.OllamaRuleFallback


class OllamaRuleFallbackTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict("os.environ", {"OLLAMA_BASE_URL": "http://localhost:11434/v1"})
        env.start()
        self.addCleanup(env.stop)
        self.calls = []

    def fallback(self, handler):
        def record(request):
            self.calls.append(request)
            return handler(request)
        return OllamaRuleFallback(httpx.MockTransport(record))

    def test_chooses_small_installed_model_and_parses_rule(self):
        def handler(request):
            if request.url.path == "/api/tags":
                return httpx.Response(200, json={"models": [
                    {"name": "text-large", "size": 100},
                    {"name": "embed-small", "size": 2},
                    {"name": "text:cloud", "size": 1},
                    {"name": "cloudish-alias", "size": 1},
                    {"name": "aliased", "size": 1, "remote_model": "text"},
                    {"name": "text-small", "size": 20},
                ]})
            self.assertEqual(request.url.path, "/api/chat")
            body = json.loads(request.content)
            self.assertEqual(body["model"], "text-small")
            self.assertFalse(body["stream"])
            return httpx.Response(200, json={"message": {
                "content": '{"css_selector":"img#cover","target_attr":"src"}',
            }})

        result = self.fallback(handler).infer('<img id="cover" src="/fixture.png">')
        self.assertEqual(result, ("text-small", {"css_selector": "img#cover", "target_attr": "src"}))
        self.assertEqual([r.url.host for r in self.calls], ["127.0.0.1", "127.0.0.1"])

    def test_offline_once_then_continue_without_model(self):
        def offline(request):
            raise httpx.ConnectError("connection refused", request=request)
        fallback = self.fallback(offline)
        self.assertIsNone(fallback.infer("fixture"))
        self.assertIsNone(fallback.infer("another fixture"))
        self.assertEqual(len(self.calls), 1)

    def test_no_usable_models_does_not_call_chat(self):
        fallback = self.fallback(lambda req: httpx.Response(200, json={"models": [
            {"name": "text:cloud", "size": 5}, {"name": "text", "size": 0},
        ]}))
        self.assertIsNone(fallback.infer("fixture"))
        self.assertEqual([r.url.path for r in self.calls], ["/api/tags"])

    def test_remote_endpoint_does_not_receive_any_request(self):
        with patch.dict("os.environ", {"OLLAMA_BASE_URL": "https://example.test"}):
            fallback = self.fallback(lambda req: self.fail("unexpected network request"))
            self.assertIsNone(fallback.infer("fixture"))

    def test_redirect_is_not_followed(self):
        fallback = self.fallback(lambda req: httpx.Response(
            307, headers={"Location": "https://example.test/api/tags"}
        ))
        self.assertIsNone(fallback.infer("fixture"))
        self.assertEqual(len(self.calls), 1)

    def test_invalid_model_response_produces_no_rule(self):
        def handler(request):
            if request.url.path == "/api/tags":
                return httpx.Response(200, json={"models": [{"name": "text", "size": 20}]})
            return httpx.Response(200, json={"message": {
                "content": '{"css_selector":"img","target_attr":"onclick"}',
            }})
        self.assertIsNone(self.fallback(handler).infer("fixture"))


if __name__ == "__main__":
    unittest.main()
