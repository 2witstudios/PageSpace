import { readFile } from 'node:fs/promises';
import ts from 'typescript';

/** An element that is, or wraps, a text field: `input`, `Textarea`, `CommandPrimitive.Input`, `TaskSearchInput`. */
const FIELD_TAG = /^(?:input|textarea|[\w.]*(?:Input|Textarea))$/;

/** The value of each constant and function in the file, by name: a field can name its classes through one. */
const constantsOf = (source) => {
  const found = new Map();
  const visit = (node) => {
    const value = ts.isVariableDeclaration(node) ? node.initializer : ts.isFunctionDeclaration(node) ? node.body : undefined;
    if (value && node.name && ts.isIdentifier(node.name)) found.set(node.name.text, [...(found.get(node.name.text) ?? []), value]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const importsOf = (source) => {
  const found = new Set();
  for (const statement of source.statements) {
    const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
    if (clause?.name) found.add(clause.name.text);
    const named = clause?.namedBindings;
    if (named && ts.isNamedImports(named)) for (const { name } of named.elements) found.add(name.text);
  }
  return found;
};

/** The class names one .tsx source gives its text fields. Throws on one it cannot read, so none is missed quietly. */
export const fieldClassesIn = (code, file = 'source.tsx') => {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const constants = constantsOf(source);
  const imports = importsOf(source);
  const classes = new Set();
  const read = new Set();
  const collect = (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      for (const name of node.text.split(/\s+/)) if (name) classes.add(name);
      return;
    }
    if (ts.isIdentifier(node)) {
      if (imports.has(node.text) && node.text !== 'cn') throw new Error(`${file}: a text field takes classes from the imported ${node.text}, which this script does not follow`);
      if (read.has(node.text)) return;
      read.add(node.text);
      for (const initializer of constants.get(node.text) ?? []) collect(initializer);
      return;
    }
    ts.forEachChild(node, collect);
  };
  const visit = (node) => {
    if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && FIELD_TAG.test(node.tagName.getText(source))) {
      for (const attribute of node.attributes.properties) {
        if (ts.isJsxAttribute(attribute) && /classname$/i.test(attribute.name.getText(source)) && attribute.initializer) collect(attribute.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return classes;
};

/** The class names every text field in these files is given. */
export const fieldClassesOf = async (files) => {
  const each = await Promise.all(files.map(async (file) => fieldClassesIn(await readFile(file, 'utf8'), file)));
  return new Set(each.flatMap((classes) => [...classes]));
};
