/**
 * documents-and-file-analysis path skill — the end-to-end PageSpace recipe for this goal: which
 * pages, agents, tools, environments and schedules deliver it, the known gaps,
 * and where to go to code around them (the code-your-own-tools skill, which
 * this body points at instead of repeating).
 * Loaded on demand via load_skill / the /documents-and-file-analysis chip. Every tool and parameter
 * named here is checked against the real schemas by skill-bodies.test.ts and
 * compute-skill-bodies.test.ts; path-skill-bodies.test.ts pins its shape.
 */
export const DOCUMENTS_AND_FILE_ANALYSIS_SKILL_BODY = `# Documents and file analysis

Goal: read, extract from, compare or fix documents and uploaded files such as PDFs, scans, images, spreadsheets and archives.

## Recipe
1. **Read:** \`read_page\` on a FILE page shows images and PDFs to a vision model directly. Use \`pages\` to move through a long PDF, and \`lineStart\`/\`lineEnd\` to read its text layer. Read SHEET pages with \`read_sheet\`.
2. **Extract into the drive:** put findings in a DOCUMENT and tables in a SHEET (\`edit_sheet_cells\`). Cite the page number in the file for every figure.
3. **Heavy lifting:** \`copy_content({ from: { kind: "page", pageId: "<file page id>" }, to: { kind: "file", path: "/workspace/in.pdf" } })\` copies the file into a sandbox as its real bytes. There, use pdftotext, pdfimages, tesseract or pandas. To bring results back, \`copy_content\` to a page, or to new_file_page for a real file.
4. **Edit documents:** read first, then \`replace_lines\` or \`insert_content\`. The \`writing-documents\` skill covers the formats.
5. **Compare versions:** read both versions and write a table of the changes. Script the diff when there are many files.
6. **Batch work** (a folder of invoices or receipts): process the files in a sandbox script, write one SHEET row per file, then spot-check a sample against the originals with \`read_page\`.

## Gaps
- There is no e-signature. Instead, collect a typed name and date through a CANVAS form wired with \`provision_form_target\` into a SHEET, and tell the person it is not a legal e-signature.
- There is no converter tool (docx to pdf, scans to text, and so on). Use LibreOffice, pandoc or tesseract in a sandbox, following the \`code-your-own-tools\` skill.
- Text-only models get only the extracted text. A scan or chart needs a vision model or OCR.

The work is done when every extracted number traces back to a page in the source file.
`;
