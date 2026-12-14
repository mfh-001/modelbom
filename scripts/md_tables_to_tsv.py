"""Convert markdown tables to the same TSV format extract_tables.js outputs.

usage: python scripts/md_tables_to_tsv.py page.md > out.tsv
"""

import re
import sys

ANCHOR = re.compile(r"<a id=\"[^\"]*\"></a>")


def convert(text: str) -> str:
    out = []
    section = ""
    table_no = -1
    in_table = False
    for line in text.splitlines():
        if line.startswith("## "):
            section = line[3:].strip()
        if line.startswith("|"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if all(re.fullmatch(r"-+", c) for c in cells):
                continue
            if not in_table:
                table_no += 1
                out.append(f"#{table_no}\t{section}")
                in_table = True
            cells = [ANCHOR.sub("", c).strip() for c in cells]
            out.append(f"{table_no}\t" + "\t".join(cells))
        else:
            in_table = False
    return "\n".join(out)


if __name__ == "__main__":
    sys.stdout.write(convert(open(sys.argv[1], encoding="utf-8").read()))
