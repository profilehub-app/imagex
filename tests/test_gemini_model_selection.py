import unittest
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace

# Load the pure selector without the I/O-heavy scout package initializer.
_spec = spec_from_file_location("gemini_model_selection", Path(__file__).resolve().parents[1] / "src/scout/gemini_model_selection.py")
_selector = module_from_spec(_spec)
_spec.loader.exec_module(_selector)
select_generation_models = _selector.select_generation_models


def model(name, *actions):
    return SimpleNamespace(name=name, supported_actions=actions)


class GeminiModelSelectionTests(unittest.TestCase):
    def test_uses_only_advertised_text_models_and_prefers_stable_flash(self):
        compatible = "generateContent"
        catalog = iter([
            model("models/carbon-preview", compatible),
            model("models/neon-flash", compatible),
            model("models/hydrogen-tts", compatible),
            model("models/hydrogen", "embedContent"),
            model("models/carbon", compatible),
            model("models/carbon", compatible),
            model("models/neon-flash-live", compatible),
            model("models/x?key=bad", compatible),
        ])
        self.assertEqual(select_generation_models(catalog), [
            "models/neon-flash", "models/carbon", "models/carbon-preview",
        ])

    def test_consumes_lazy_catalog_beyond_first_page(self):
        visited = []

        def paged_catalog():
            visited.append(1)
            for index in range(50):
                yield model(f"models/embedding-{index}", "embedContent")
            visited.append(2)
            yield model("models/general-text", "generateContent")

        self.assertEqual(select_generation_models(paged_catalog()), ["models/general-text"])
        self.assertEqual(visited, [1, 2])

    def test_no_compatible_model_means_no_fabricated_default(self):
        self.assertEqual(select_generation_models([
            model("models/a", "countTokens"),
            model("models/b"),
            model(None, "generateContent"),
        ]), [])


if __name__ == "__main__":
    unittest.main()
