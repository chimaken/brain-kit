/**
 * Which declaration a name refers to, by lexical scope alone and without a type
 * checker: the resolution the AST gates share (#5258). The SQLite prepare gate
 * follows a name to its `const` SQL text (`scripts/checks/check-sqlite-prepare.ts`),
 * and the test-helper gate follows a deadline to the declaration that bounds it
 * (`scripts/checks/check-test-helpers.ts`).
 */
import ts from "typescript";

/** Whether a binding name (an identifier or a destructuring pattern) binds `name`. */
function binds(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some(
    (element) => !ts.isOmittedExpression(element) && binds(element.name, name),
  );
}

/**
 * A `var` anywhere in a function's or file's own body that declares `name`, in
 * a nested block or a `for` header too, but not inside a nested function: a
 * `var` is function-scoped wherever it sits (#5048).
 */
function hoistedVar(scope: ts.Node, name: string): ts.VariableDeclaration | undefined {
  let found: ts.VariableDeclaration | undefined;
  const walk = (node: ts.Node): boolean => {
    if (node !== scope && ts.isFunctionLike(node)) return false;
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
      found = node.declarations.find((declaration) => binds(declaration.name, name));
      if (found) return true;
    }
    return ts.forEachChild(node, walk) === true;
  };
  walk(scope);
  return found;
}

/**
 * The declaration of `name` that `scope` itself holds: a parameter, a `for` or
 * `catch` binding, a variable, function or class statement of a block, file,
 * module or `switch`, or, in a function or the file, a `var` of its body
 * however deeply nested. `undefined` when this scope does not declare it.
 */
function declaredIn(scope: ts.Node, name: string): ts.Node | undefined {
  const inList = (list: ts.VariableDeclarationList) =>
    list.declarations.find((declaration) => binds(declaration.name, name));
  if (ts.isFunctionLike(scope)) {
    const parameter = scope.parameters.find((candidate) => binds(candidate.name, name));
    if (parameter) return parameter;
  }
  if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
    return scope.initializer && ts.isVariableDeclarationList(scope.initializer)
      ? inList(scope.initializer)
      : undefined;
  }
  if (ts.isCatchClause(scope))
    return scope.variableDeclaration && binds(scope.variableDeclaration.name, name)
      ? scope.variableDeclaration
      : undefined;
  const statements =
    ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)
      ? scope.statements
      : ts.isCaseBlock(scope)
        ? scope.clauses.flatMap((clause) => [...clause.statements])
        : [];
  for (const statement of statements) {
    if (ts.isVariableStatement(statement)) {
      const found = inList(statement.declarationList);
      if (found) return found;
    } else if (
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    )
      return statement;
  }
  return ts.isFunctionLike(scope) || ts.isSourceFile(scope) ? hoistedVar(scope, name) : undefined;
}

/** The declaration a name reads: the nearest enclosing scope that declares it, so an inner one shadows an outer one. */
export function declarationOf(use: ts.Identifier): ts.Node | undefined {
  for (let scope = use.parent; scope; scope = scope.parent) {
    const found = declaredIn(scope, use.text);
    if (found) return found;
  }
  return undefined;
}
