from collections.abc import Callable
from dataclasses import dataclass
from importlib import metadata

import tree_sitter_javascript as ts_javascript
import tree_sitter_typescript as ts_typescript
from tree_sitter import Language, Parser

from analyzer.schemas.indexing import SupportedSourceLanguage


class GrammarLoadError(RuntimeError):
    """Raised when a required Tree-sitter grammar or metadata package fails to load."""


@dataclass(frozen=True, slots=True)
class GrammarVersionMetadata:
    tree_sitter_version: str
    ts_grammar_version: str
    js_grammar_version: str


@dataclass(frozen=True, slots=True)
class GrammarEntry:
    language: SupportedSourceLanguage
    ts_language: Language
    package_name: str
    package_version: str


def _default_language_loaders() -> dict[SupportedSourceLanguage, tuple[str, Callable[[], object]]]:
    return {
        "typescript": ("tree-sitter-typescript", ts_typescript.language_typescript),
        "tsx": ("tree-sitter-typescript", ts_typescript.language_tsx),
        "javascript": ("tree-sitter-javascript", ts_javascript.language),
        "jsx": ("tree-sitter-javascript", ts_javascript.language),
    }


class GrammarRegistry:
    """Thread-safe immutable registry of Tree-sitter Language grammars.

    Language instances are immutable and shared; Parser instances are mutable and
    NOT thread-safe, so callers must request a fresh Parser per task via create_parser().
    """

    def __init__(
        self,
        *,
        version_lookup: Callable[[str], str] = metadata.version,
        language_loaders: (
            dict[SupportedSourceLanguage, tuple[str, Callable[[], object]]] | None
        ) = None,
    ) -> None:
        loaders = language_loaders if language_loaders is not None else _default_language_loaders()
        try:
            self._tree_sitter_version = version_lookup("tree-sitter")
            self._ts_grammar_version = version_lookup("tree-sitter-typescript")
            self._js_grammar_version = version_lookup("tree-sitter-javascript")
        except Exception as exc:  # noqa: BLE001
            raise GrammarLoadError(f"Failed to read Tree-sitter package version: {exc}") from exc

        entries: dict[SupportedSourceLanguage, GrammarEntry] = {}
        for lang_name, (pkg_name, loader_fn) in loaders.items():
            try:
                pkg_version = version_lookup(pkg_name)
                raw_lang = loader_fn()
                ts_lang = Language(raw_lang)
            except Exception as exc:  # noqa: BLE001
                raise GrammarLoadError(
                    f"Failed to load Tree-sitter grammar '{lang_name}' from '{pkg_name}': {exc}"
                ) from exc
            entries[lang_name] = GrammarEntry(
                language=lang_name,
                ts_language=ts_lang,
                package_name=pkg_name,
                package_version=pkg_version,
            )

        required: tuple[SupportedSourceLanguage, ...] = (
            "typescript",
            "tsx",
            "javascript",
            "jsx",
        )
        for req in required:
            if req not in entries:
                raise GrammarLoadError(f"Missing required Tree-sitter grammar registration: {req}")

        self._entries = entries

    def get_entry(self, language: SupportedSourceLanguage) -> GrammarEntry:
        entry = self._entries.get(language)
        if entry is None:
            raise GrammarLoadError(f"Unsupported Tree-sitter language: {language}")
        return entry

    def create_parser(self, language: SupportedSourceLanguage) -> Parser:
        """Create a fresh, unshared Parser instance for the given language."""
        entry = self.get_entry(language)
        return Parser(entry.ts_language)

    def get_version_metadata(self) -> GrammarVersionMetadata:
        return GrammarVersionMetadata(
            tree_sitter_version=self._tree_sitter_version,
            ts_grammar_version=self._ts_grammar_version,
            js_grammar_version=self._js_grammar_version,
        )
