"""Small Premiere XML rate helper."""
from __future__ import annotations

import xml.etree.ElementTree as ET


def _premiere_rate(parent: ET.Element, timebase: int, is_ntsc: bool) -> None:
    rate = ET.SubElement(parent, "rate")
    ET.SubElement(rate, "timebase").text = str(timebase)
    ET.SubElement(rate, "ntsc").text = "TRUE" if is_ntsc else "FALSE"
