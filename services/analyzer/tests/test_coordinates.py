import pytest

from analyzer.engine.coordinates import CoordinateError, LineIndex, SourcePosition, SourceSpan


def test_ascii_and_empty_source_coordinates() -> None:
    empty = LineIndex.from_bytes(b"")
    assert empty.line_count == 1
    assert empty.offset_to_position(0) == SourcePosition(1, 1)

    ascii_src = LineIndex.from_bytes(b"const x = 1;")
    assert ascii_src.span_from_bytes(6, 7) == SourceSpan(1, 7, 1, 8)
    assert ascii_src.offset_to_position(12) == SourcePosition(1, 13)


def test_lf_and_crlf_line_endings_and_post_newline_positions() -> None:
    lf_bytes = b"const a = 1;\nconst b = 2;\n"
    crlf_bytes = b"const a = 1;\r\nconst b = 2;\r\n"

    lf = LineIndex.from_bytes(lf_bytes)
    crlf = LineIndex.from_bytes(crlf_bytes)

    assert lf.line_count == 3
    assert crlf.line_count == 3

    # Position immediately after first newline is (2, 1) in both LF and CRLF
    assert lf.offset_to_position(lf_bytes.index(b"const b")) == SourcePosition(2, 1)
    assert crlf.offset_to_position(crlf_bytes.index(b"const b")) == SourcePosition(2, 1)

    # EOF position after trailing newline is (3, 1)
    assert lf.offset_to_position(len(lf_bytes)) == SourcePosition(3, 1)
    assert crlf.offset_to_position(len(crlf_bytes)) == SourcePosition(3, 1)

    # Multiline declaration span
    b_start = lf_bytes.index(b"const b")
    b_end = lf_bytes.index(b";", b_start) + 1
    assert lf.span_from_bytes(0, b_end) == SourceSpan(1, 1, 2, 13)


def test_accented_and_supplementary_unicode_utf16_columns() -> None:
    # 'café' has 'é' (2 UTF-8 bytes, 1 UTF-16 code unit)
    # '🚀' has 4 UTF-8 bytes, 2 UTF-16 code units (surrogate pair)
    source = "/* 🚀 */ function café() {}\n".encode()
    idx = LineIndex.from_bytes(source)

    fn_start = source.index(b"caf")
    fn_end = fn_start + len("café".encode())
    # "/* " (3) + "🚀" (2 UTF-16 units) + " */ function " (13) = 18 -> 1-based col 19
    # "café" is 4 UTF-16 units -> end_column = 19 + 4 = 23 (end-exclusive)
    assert idx.span_from_bytes(fn_start, fn_end) == SourceSpan(1, 19, 1, 23)


def test_rejects_invalid_utf8_and_invalid_byte_offsets() -> None:
    with pytest.raises(CoordinateError, match="not valid UTF-8"):
        LineIndex.from_bytes(b"\xff\xfe")

    # '🚀' is 4 bytes starting at index 6
    idx = LineIndex.from_bytes("const 🚀 = 1;".encode())
    with pytest.raises(CoordinateError, match="out of bounds"):
        idx.offset_to_position(-1)
    with pytest.raises(CoordinateError, match="out of bounds"):
        idx.offset_to_position(100)
    with pytest.raises(CoordinateError, match="inside a UTF-8 multibyte sequence"):
        idx.offset_to_position(7)
    with pytest.raises(CoordinateError, match="precedes start"):
        idx.span_from_bytes(5, 2)
