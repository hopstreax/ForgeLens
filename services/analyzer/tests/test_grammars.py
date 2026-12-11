import pytest

from analyzer.engine.grammars import GrammarLoadError, GrammarRegistry


def test_registers_all_four_grammars_and_reports_installed_versions() -> None:
    registry = GrammarRegistry()
    meta = registry.get_version_metadata()

    assert meta.tree_sitter_version
    assert meta.ts_grammar_version
    assert meta.js_grammar_version

    ts_entry = registry.get_entry("typescript")
    tsx_entry = registry.get_entry("tsx")
    js_entry = registry.get_entry("javascript")
    jsx_entry = registry.get_entry("jsx")

    assert ts_entry.package_name == "tree-sitter-typescript"
    assert tsx_entry.package_name == "tree-sitter-typescript"
    assert js_entry.package_name == "tree-sitter-javascript"
    assert jsx_entry.package_name == "tree-sitter-javascript"
    assert ts_entry.package_version == meta.ts_grammar_version
    assert js_entry.package_version == meta.js_grammar_version


def test_creates_distinct_parsers_and_parses_each_supported_language() -> None:
    registry = GrammarRegistry()
    samples = {
        "typescript": b"export function greet(name: string): string { return name; }",
        "tsx": b"export const Box = () => <div className='ok'>hi</div>;",
        "javascript": b"export function add(a, b) { return a + b; }",
        "jsx": b"export const App = () => <main>hello</main>;",
    }

    p1 = registry.create_parser("typescript")
    p2 = registry.create_parser("typescript")
    assert p1 is not p2

    for lang, source in samples.items():
        parser = registry.create_parser(lang)  # type: ignore[arg-type]
        tree = parser.parse(source)
        assert tree.root_node.type == "program"
        assert not tree.root_node.has_error


def test_fails_clearly_when_grammar_or_metadata_fails_to_load() -> None:
    def failing_loader() -> object:
        raise RuntimeError("native shared library missing")

    with pytest.raises(GrammarLoadError, match="Failed to load Tree-sitter grammar"):
        GrammarRegistry(
            language_loaders={
                "typescript": ("tree-sitter-typescript", failing_loader),
            }
        )

    def missing_version(_pkg: str) -> str:
        raise LookupError("package not installed")

    with pytest.raises(GrammarLoadError, match="Failed to read Tree-sitter package version"):
        GrammarRegistry(version_lookup=missing_version)
