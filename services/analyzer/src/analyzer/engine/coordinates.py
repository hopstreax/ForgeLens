from bisect import bisect_right
from dataclasses import dataclass


class CoordinateError(ValueError):
    """Raised when source bytes or byte offsets cannot map to valid UTF-16 coordinates."""


@dataclass(frozen=True, slots=True)
class SourcePosition:
    """1-based line and 1-based UTF-16 code-unit column."""

    line: int
    column: int


@dataclass(frozen=True, slots=True)
class SourceSpan:
    """Start-inclusive, end-exclusive 1-based UTF-16 source span."""

    start_line: int
    start_column: int
    end_line: int
    end_column: int


class LineIndex:
    """Reusable UTF-8 byte-offset to 1-based UTF-16 (line, column) index.

    Preserves raw LF and CRLF line endings without modifying source bytes.
    """

    def __init__(self, source_bytes: bytes) -> None:
        try:
            source_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise CoordinateError(f"Source is not valid UTF-8: {exc}") from exc

        self._source_bytes = source_bytes
        line_starts = [0]
        pos = 0
        while True:
            nl_idx = source_bytes.find(b"\n", pos)
            if nl_idx == -1:
                break
            line_starts.append(nl_idx + 1)
            pos = nl_idx + 1
        self._line_starts = line_starts

    @classmethod
    def from_bytes(cls, source_bytes: bytes) -> "LineIndex":
        return cls(source_bytes)

    @property
    def line_count(self) -> int:
        return len(self._line_starts)

    def offset_to_position(self, byte_offset: int) -> SourcePosition:
        total_len = len(self._source_bytes)
        if byte_offset < 0 or byte_offset > total_len:
            raise CoordinateError(
                f"Byte offset {byte_offset} out of bounds for source length {total_len}"
            )

        if byte_offset < total_len and (self._source_bytes[byte_offset] & 0xC0) == 0x80:
            raise CoordinateError(
                f"Byte offset {byte_offset} falls inside a UTF-8 multibyte sequence"
            )

        line_idx = bisect_right(self._line_starts, byte_offset) - 1
        line_start = self._line_starts[line_idx]
        line_prefix = self._source_bytes[line_start:byte_offset]
        utf16_units = len(line_prefix.decode("utf-8").encode("utf-16-le")) // 2
        return SourcePosition(line=line_idx + 1, column=utf16_units + 1)

    def span_from_bytes(self, start_byte: int, end_byte: int) -> SourceSpan:
        if end_byte < start_byte:
            raise CoordinateError(
                f"End byte offset {end_byte} precedes start byte offset {start_byte}"
            )
        start = self.offset_to_position(start_byte)
        end = self.offset_to_position(end_byte)
        return SourceSpan(
            start_line=start.line,
            start_column=start.column,
            end_line=end.line,
            end_column=end.column,
        )
