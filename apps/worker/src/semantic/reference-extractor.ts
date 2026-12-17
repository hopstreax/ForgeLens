import type {
  SemanticResolutionReason,
  SemanticStructuralSymbolRef,
  SymbolEdgeKind,
} from '@forgelens/contracts';
import ts from 'typescript';
import { followAliasChain } from './module-resolver.js';
import { classifyVirtualPath } from './path-utils.js';
import { SemanticEdgeCollector } from './semantic-collector.js';
import { getNodeSpan1Based, StructuralSymbolIndex } from './symbol-aligner.js';

function isDeclarationNameNode(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;

  if (
    ts.isFunctionDeclaration(parent) ||
    ts.isFunctionExpression(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isClassExpression(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) ||
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignature(parent) ||
    ts.isGetAccessorDeclaration(parent) ||
    ts.isSetAccessorDeclaration(parent) ||
    ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) ||
    ts.isEnumDeclaration(parent) ||
    ts.isEnumMember(parent) ||
    ts.isModuleDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isTypeParameterDeclaration(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isImportEqualsDeclaration(parent) ||
    ts.isExportSpecifier(parent) ||
    ts.isNamespaceExport(parent)
  ) {
    if (parent.name === node) return true;
  }

  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) {
    if (parent.propertyName === node || parent.name === node) return true;
  }

  // Object literal property key `{ foo: 1 }` is a declaration name, NOT a reference
  // (ShorthandPropertyAssignment `{ foo }` IS a reference and is NOT excluded here)
  if (ts.isPropertyAssignment(parent) && parent.name === node) {
    return true;
  }

  return false;
}

function extractPkgFromNodeModulesPath(repoPath: string): string {
  const idx = repoPath.indexOf('node_modules/');
  if (idx === -1) return 'external';
  const rest = repoPath.slice(idx + 'node_modules/'.length);
  const parts = rest.split('/');
  if (parts[0]?.startsWith('@') && parts.length >= 2) {
    if (parts[0] === '@types' && parts[1]) {
      return parts[1].replace(/__/, '/').replace(/^([^/]+)\//, '@$1/');
    }
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? 'external';
}

function isNamespaceModuleOnlySymbol(decls: readonly ts.Declaration[]): boolean {
  return decls.length > 0 && decls.every((d) => ts.isSourceFile(d));
}

function isIgnoredBuiltinGlobal(name: string): boolean {
  return name === 'undefined' || name === 'NaN' || name === 'Infinity' || name === 'arguments';
}

export function extractCallAndReferenceEdges(options: {
  program: ts.Program;
  checker: ts.TypeChecker;
  structuralSymbols: readonly SemanticStructuralSymbolRef[];
  collector: SemanticEdgeCollector;
}): void {
  const { program, checker, structuralSymbols, collector } = options;
  const symbolIndex = new StructuralSymbolIndex(structuralSymbols);

  const repoSourceFiles = program
    .getSourceFiles()
    .map((sf) => ({ sf, classified: classifyVirtualPath(sf.fileName) }))
    .filter((item) => item.classified.root === 'REPO' && item.classified.repoPath.length > 0)
    .sort((a, b) => {
      const pa = (a.classified as { repoPath: string }).repoPath;
      const pb = (b.classified as { repoPath: string }).repoPath;
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });

  for (const { sf, classified } of repoSourceFiles) {
    if (classified.root !== 'REPO') continue;
    const sourceFilePath = classified.repoPath;
    const handledNodes = new Set<ts.Node>();

    const emitTargetFromSymbol = (params: {
      siteNode: ts.Node;
      rawName: string;
      edgeKind: SymbolEdgeKind;
      sourceSymbolId: string | null;
      symbol: ts.Symbol | undefined;
      preferredDecls?: readonly ts.Declaration[];
      preferReason?: SemanticResolutionReason;
      unresolvedReason: SemanticResolutionReason;
    }) => {
      const span = getNodeSpan1Based(params.siteNode, sf);

      if (!params.symbol && (!params.preferredDecls || params.preferredDecls.length === 0)) {
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: params.unresolvedReason,
          ...span,
        });
        return;
      }

      let decls: readonly ts.Declaration[] = params.preferredDecls ?? [];
      let isAliased = false;

      if (decls.length === 0 && params.symbol) {
        isAliased = (params.symbol.flags & ts.SymbolFlags.Alias) !== 0;
        const walked = followAliasChain(params.symbol, checker);
        if (walked.status === 'CYCLE') {
          collector.pushEdge({
            edgeKind: params.edgeKind,
            sourceFilePath,
            sourceSymbolId: params.sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName: params.rawName,
            resolutionStatus: 'UNRESOLVED',
            resolutionReason: 'REEXPORT_CYCLE',
            ...span,
          });
          return;
        }
        if (walked.status === 'DEPTH_LIMIT') {
          collector.pushEdge({
            edgeKind: params.edgeKind,
            sourceFilePath,
            sourceSymbolId: params.sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName: params.rawName,
            resolutionStatus: 'UNRESOLVED',
            resolutionReason: 'REEXPORT_DEPTH_LIMIT',
            ...span,
          });
          return;
        }

        if ((walked.symbol.flags & ts.SymbolFlags.TypeParameter) !== 0) {
          return;
        }

        decls = (walked.symbol.declarations ?? []).filter(
          (d) =>
            !ts.isImportSpecifier(d) &&
            !ts.isImportClause(d) &&
            !ts.isNamespaceImport(d) &&
            !ts.isExportSpecifier(d),
        );

        // Skip module-namespace-only identifiers (e.g., `ns` in `ns.foo()`)
        if (isNamespaceModuleOnlySymbol(decls)) {
          return;
        }

        // Skip parameter value reads in REFERENCES (parameters are not structural symbols)
        if (
          params.edgeKind === 'REFERENCES' &&
          decls.length > 0 &&
          decls.every((d) => ts.isParameter(d))
        ) {
          return;
        }
      }

      if (decls.length === 0) {
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'UNRESOLVED',
          resolutionReason: params.unresolvedReason,
          ...span,
        });
        return;
      }

      // Check trusted TypeScript standard library declarations
      const tsLibDecl = decls.find(
        (d) => classifyVirtualPath(d.getSourceFile().fileName).root === 'TS_LIB',
      );
      if (tsLibDecl) {
        const libClass = classifyVirtualPath(tsLibDecl.getSourceFile().fileName);
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: libClass.root === 'TS_LIB' ? libClass.libName : 'typescript-lib',
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_EXTERNAL',
          resolutionReason: 'TS_LIB_DECLARATION',
          ...span,
        });
        return;
      }

      // Check node_modules external .d.ts declarations
      const nodeModulesDecl = decls.find((d) => {
        const c = classifyVirtualPath(d.getSourceFile().fileName);
        return c.root === 'REPO' && c.repoPath.startsWith('node_modules/');
      });
      if (nodeModulesDecl) {
        const c = classifyVirtualPath(nodeModulesDecl.getSourceFile().fileName);
        const pkg = c.root === 'REPO' ? extractPkgFromNodeModulesPath(c.repoPath) : 'external';
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: pkg,
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_EXTERNAL',
          resolutionReason: 'EXTERNAL_DECLARATION_RESOLVED',
          ...span,
        });
        return;
      }

      // Align declarations strictly to existing structural symbols
      const matched = new Map<string, { symbolId: string; filePath: string }>();
      let sawAmbiguous = false;

      for (const decl of decls) {
        const aligned = symbolIndex.alignDeclaration(decl);
        if (aligned.status === 'MATCHED') {
          matched.set(aligned.symbolId, {
            symbolId: aligned.symbolId,
            filePath: aligned.filePath,
          });
        } else if (aligned.status === 'AMBIGUOUS') {
          sawAmbiguous = true;
        }
      }

      if (sawAmbiguous || matched.size > 1) {
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'AMBIGUOUS',
          resolutionReason:
            params.edgeKind === 'CALLS' && decls.length > 1
              ? 'OVERLOAD_UNRESOLVED'
              : 'AMBIGUOUS_DECLARATION',
          ...span,
        });
        return;
      }

      if (matched.size === 1) {
        const target = [...matched.values()][0]!;
        collector.pushEdge({
          edgeKind: params.edgeKind,
          sourceFilePath,
          sourceSymbolId: params.sourceSymbolId,
          targetFilePath: target.filePath,
          targetSymbolId: target.symbolId,
          externalPackage: null,
          rawName: params.rawName,
          resolutionStatus: 'RESOLVED_INTERNAL',
          resolutionReason:
            params.preferReason ?? (isAliased ? 'ALIASED_EXPORT_RESOLVED' : 'DIRECT_DECLARATION'),
          ...span,
        });
        return;
      }

      collector.pushEdge({
        edgeKind: params.edgeKind,
        sourceFilePath,
        sourceSymbolId: params.sourceSymbolId,
        targetFilePath: null,
        targetSymbolId: null,
        externalPackage: null,
        rawName: params.rawName,
        resolutionStatus: 'UNRESOLVED',
        resolutionReason: 'UNRESOLVED_SYMBOL_ALIGNMENT',
        ...span,
      });
    };

    const handleCallOrNew = (node: ts.CallExpression | ts.NewExpression): void => {
      const expr = node.expression;
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        return; // Handled by module-resolver.ts
      }

      const span = getNodeSpan1Based(node, sf);
      const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
        sourceFilePath,
        span.startLine,
        span.startColumn,
      );
      const isNew = ts.isNewExpression(node);

      // Mark callee nodes handled so REFERENCES does not double-emit
      handledNodes.add(expr);
      if (ts.isPropertyAccessExpression(expr)) {
        handledNodes.add(expr.name);
      }

      // 1. Dynamic element-access call: obj[key]()
      if (ts.isElementAccessExpression(expr)) {
        collector.pushEdge({
          edgeKind: 'CALLS',
          sourceFilePath,
          sourceSymbolId,
          targetFilePath: null,
          targetSymbolId: null,
          externalPackage: null,
          rawName: expr.getText(sf).slice(0, 120),
          resolutionStatus: 'DYNAMIC',
          resolutionReason: 'DYNAMIC_DISPATCH',
          ...span,
        });
        return;
      }

      const rawName = ts.isPropertyAccessExpression(expr)
        ? expr.name.text
        : ts.isIdentifier(expr)
          ? expr.text
          : expr.getText(sf).slice(0, 120);

      // 2. Receiver type inspection for property calls: obj.method()
      if (ts.isPropertyAccessExpression(expr)) {
        const receiverType = checker.getTypeAtLocation(expr.expression);
        if ((receiverType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
          collector.pushEdge({
            edgeKind: 'CALLS',
            sourceFilePath,
            sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName,
            resolutionStatus: 'DYNAMIC',
            resolutionReason: 'ANY_RECEIVER',
            ...span,
          });
          return;
        }

        // Union receiver check: resolve only if all non-nullish constituents share a single symbolId
        if (receiverType.isUnion()) {
          const nonNullish = receiverType.types.filter(
            (t) => (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) === 0,
          );
          if (nonNullish.length > 1) {
            const targetIds = new Set<string>();
            let targetPath: string | null = null;
            let allInternalSingle = true;

            for (const memberType of nonNullish) {
              const propSym = checker.getPropertyOfType(memberType, expr.name.text);
              if (!propSym) {
                allInternalSingle = false;
                break;
              }
              const walked = followAliasChain(propSym, checker);
              if (walked.status !== 'RESOLVED') {
                allInternalSingle = false;
                break;
              }
              const decls = walked.symbol.declarations ?? [];
              let alignedOne: { symbolId: string; filePath: string } | null = null;
              for (const d of decls) {
                const a = symbolIndex.alignDeclaration(d);
                if (a.status === 'MATCHED') {
                  if (alignedOne && alignedOne.symbolId !== a.symbolId) {
                    allInternalSingle = false;
                    break;
                  }
                  alignedOne = { symbolId: a.symbolId, filePath: a.filePath };
                }
              }
              if (!alignedOne) {
                allInternalSingle = false;
                break;
              }
              targetIds.add(alignedOne.symbolId);
              targetPath = alignedOne.filePath;
            }

            if (allInternalSingle && targetIds.size === 1 && targetPath !== null) {
              collector.pushEdge({
                edgeKind: 'CALLS',
                sourceFilePath,
                sourceSymbolId,
                targetFilePath: targetPath,
                targetSymbolId: [...targetIds][0]!,
                externalPackage: null,
                rawName,
                resolutionStatus: 'RESOLVED_INTERNAL',
                resolutionReason: 'COMMON_UNION_MEMBER',
                ...span,
              });
              return;
            }

            collector.pushEdge({
              edgeKind: 'CALLS',
              sourceFilePath,
              sourceSymbolId,
              targetFilePath: null,
              targetSymbolId: null,
              externalPackage: null,
              rawName,
              resolutionStatus: 'DYNAMIC',
              resolutionReason: 'DYNAMIC_DISPATCH',
              ...span,
            });
            return;
          }
        }
      }

      // 3. Callback parameter check for bare identifier calls
      const calleeSym = checker.getSymbolAtLocation(
        ts.isPropertyAccessExpression(expr) ? expr.name : expr,
      );
      if (calleeSym) {
        const walked = followAliasChain(calleeSym, checker);
        if (
          walked.status === 'RESOLVED' &&
          walked.symbol.declarations?.length &&
          walked.symbol.declarations.every((d) => ts.isParameter(d))
        ) {
          collector.pushEdge({
            edgeKind: 'CALLS',
            sourceFilePath,
            sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName,
            resolutionStatus: 'DYNAMIC',
            resolutionReason: 'CALLBACK_PARAMETER',
            ...span,
          });
          return;
        }
      }

      // 4. Resolved signature evidence (handles overloads and constructors)
      const resolvedSig = checker.getResolvedSignature(node);
      if (resolvedSig?.declaration) {
        let sigDecl: ts.Declaration = resolvedSig.declaration;
        if (
          (ts.isArrowFunction(sigDecl) || ts.isFunctionExpression(sigDecl)) &&
          sigDecl.parent &&
          ts.isVariableDeclaration(sigDecl.parent)
        ) {
          sigDecl = sigDecl.parent;
        }
        const walkedCallee = calleeSym ? followAliasChain(calleeSym, checker) : null;
        const symDeclCount =
          walkedCallee?.status === 'RESOLVED'
            ? (walkedCallee.symbol.declarations?.length ?? 0)
            : (calleeSym?.declarations?.length ?? 0);
        const reason: SemanticResolutionReason = isNew
          ? 'CONSTRUCTOR_CALL_RESOLVED'
          : symDeclCount > 1
            ? 'RESOLVED_OVERLOAD'
            : ts.isPropertyAccessExpression(expr) &&
                calleeSym &&
                (checker.getSymbolAtLocation(expr.expression)?.flags ?? 0) & ts.SymbolFlags.Alias
              ? 'NAMESPACE_MEMBER_RESOLVED'
              : 'DIRECT_DECLARATION';

        emitTargetFromSymbol({
          siteNode: node,
          rawName,
          edgeKind: 'CALLS',
          sourceSymbolId,
          symbol: calleeSym,
          preferredDecls: [sigDecl],
          preferReason: reason,
          unresolvedReason: 'UNRESOLVED_CALL_TARGET',
        });
        return;
      }

      emitTargetFromSymbol({
        siteNode: node,
        rawName,
        edgeKind: 'CALLS',
        sourceSymbolId,
        symbol: calleeSym,
        ...(isNew ? { preferReason: 'CONSTRUCTOR_CALL_RESOLVED' as const } : {}),
        unresolvedReason: 'UNRESOLVED_CALL_TARGET',
      });
    };

    const handleHeritageClauses = (
      ownerNode: ts.ClassDeclaration | ts.ClassExpression | ts.InterfaceDeclaration,
    ): void => {
      if (!ownerNode.heritageClauses || ownerNode.heritageClauses.length === 0) return;

      const alignedOwner = symbolIndex.alignDeclaration(ownerNode);
      const ownerSpan = getNodeSpan1Based(ownerNode, sf);
      const sourceSymbolId =
        alignedOwner.status === 'MATCHED'
          ? alignedOwner.symbolId
          : symbolIndex.findEnclosingSymbolId(
              sourceFilePath,
              ownerSpan.startLine,
              ownerSpan.startColumn,
            );

      for (const clause of ownerNode.heritageClauses) {
        const edgeKind: SymbolEdgeKind =
          clause.token === ts.SyntaxKind.ImplementsKeyword ? 'IMPLEMENTS' : 'EXTENDS';

        for (const exprWithTypeArgs of clause.types) {
          const baseExpr = exprWithTypeArgs.expression;
          handledNodes.add(baseExpr);
          if (ts.isPropertyAccessExpression(baseExpr)) {
            handledNodes.add(baseExpr.name);
          }

          const sym = checker.getSymbolAtLocation(
            ts.isPropertyAccessExpression(baseExpr) ? baseExpr.name : baseExpr,
          );
          const rawName = ts.isPropertyAccessExpression(baseExpr)
            ? baseExpr.name.text
            : ts.isIdentifier(baseExpr)
              ? baseExpr.text
              : baseExpr.getText(sf).slice(0, 120);

          emitTargetFromSymbol({
            siteNode: exprWithTypeArgs,
            rawName,
            edgeKind,
            sourceSymbolId,
            symbol: sym,
            unresolvedReason: 'UNRESOLVED_BASE_TYPE',
          });
        }
      }
    };

    const handleTypeNode = (node: ts.TypeReferenceNode | ts.TypeQueryNode): void => {
      const nameNode = ts.isTypeReferenceNode(node) ? node.typeName : node.exprName;
      handledNodes.add(nameNode);
      if (ts.isQualifiedName(nameNode)) {
        handledNodes.add(nameNode.left);
        handledNodes.add(nameNode.right);
      }

      const span = getNodeSpan1Based(nameNode, sf);
      const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
        sourceFilePath,
        span.startLine,
        span.startColumn,
      );

      const targetNode = ts.isQualifiedName(nameNode) ? nameNode.right : nameNode;
      const sym = checker.getSymbolAtLocation(targetNode) ?? checker.getSymbolAtLocation(nameNode);
      const rawName = ts.isQualifiedName(nameNode) ? nameNode.right.text : nameNode.text;

      emitTargetFromSymbol({
        siteNode: nameNode,
        rawName,
        edgeKind: 'TYPE_REFERENCES',
        sourceSymbolId,
        symbol: sym,
        ...(ts.isQualifiedName(nameNode)
          ? { preferReason: 'NAMESPACE_MEMBER_RESOLVED' as const }
          : {}),
        unresolvedReason: 'UNRESOLVED_TYPE_REFERENCE',
      });
    };

    const handleReferenceNode = (
      node: ts.PropertyAccessExpression | ts.ElementAccessExpression | ts.Identifier,
    ): void => {
      if (handledNodes.has(node)) return;

      if (ts.isElementAccessExpression(node)) {
        const arg = node.argumentExpression;
        if (!ts.isStringLiteral(arg) && !ts.isNumericLiteral(arg)) {
          const span = getNodeSpan1Based(node, sf);
          const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
            sourceFilePath,
            span.startLine,
            span.startColumn,
          );
          collector.pushEdge({
            edgeKind: 'REFERENCES',
            sourceFilePath,
            sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName: node.getText(sf).slice(0, 120),
            resolutionStatus: 'DYNAMIC',
            resolutionReason: 'DYNAMIC_DISPATCH',
            ...span,
          });
        }
        return;
      }

      if (ts.isPropertyAccessExpression(node)) {
        handledNodes.add(node.name);
        const span = getNodeSpan1Based(node.name, sf);
        const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
          sourceFilePath,
          span.startLine,
          span.startColumn,
        );

        const receiverType = checker.getTypeAtLocation(node.expression);
        if ((receiverType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0) {
          collector.pushEdge({
            edgeKind: 'REFERENCES',
            sourceFilePath,
            sourceSymbolId,
            targetFilePath: null,
            targetSymbolId: null,
            externalPackage: null,
            rawName: node.name.text,
            resolutionStatus: 'DYNAMIC',
            resolutionReason: 'ANY_RECEIVER',
            ...span,
          });
          return;
        }

        const sym = checker.getSymbolAtLocation(node.name);
        emitTargetFromSymbol({
          siteNode: node.name,
          rawName: node.name.text,
          edgeKind: 'REFERENCES',
          sourceSymbolId,
          symbol: sym,
          unresolvedReason: 'UNRESOLVED_REFERENCE_TARGET',
        });
        return;
      }

      // Standalone Identifier
      if (isDeclarationNameNode(node) || isIgnoredBuiltinGlobal(node.text)) {
        return;
      }
      // Skip identifiers inside import/export declarations (already handled by module-resolver)
      if (
        node.parent &&
        (ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent))
      ) {
        return;
      }

      const span = getNodeSpan1Based(node, sf);
      const sourceSymbolId = symbolIndex.findEnclosingSymbolId(
        sourceFilePath,
        span.startLine,
        span.startColumn,
      );
      const sym =
        node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
          ? (checker.getShorthandAssignmentValueSymbol(node.parent) ??
            checker.getSymbolAtLocation(node))
          : checker.getSymbolAtLocation(node);
      emitTargetFromSymbol({
        siteNode: node,
        rawName: node.text,
        edgeKind: 'REFERENCES',
        sourceSymbolId,
        symbol: sym,
        unresolvedReason: 'UNRESOLVED_REFERENCE_TARGET',
      });
    };

    const visit = (node: ts.Node): void => {
      // Skip import/export statement subtrees (already handled by module-resolver.ts)
      if (
        ts.isImportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isExportDeclaration(node)
      ) {
        return;
      }

      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        handleCallOrNew(node);
      } else if (
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node) ||
        ts.isInterfaceDeclaration(node)
      ) {
        handleHeritageClauses(node);
      } else if (ts.isTypeReferenceNode(node) || ts.isTypeQueryNode(node)) {
        handleTypeNode(node);
      } else if (
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node) ||
        ts.isIdentifier(node)
      ) {
        handleReferenceNode(node);
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }
}
