package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"testing"
)

// A box starts none of the old product. runServe cannot be run in a test (it
// signs in, registers and listens), so this reads its source: every call below
// must sit inside an `if !isYaverBox() { ... }` block. A call that has been
// deleted from runServe passes too; deleted is the strongest guard.
var oldStartupsNeverOnABox = []string{
	"globalModelSupport.Load",
	"ensureScreenlogDepsBestEffort",
	"resumeScreenlogIfEnabled",
	"pruneRecapsBestEffort",
	"ReapOrphanedDevChildren",
	"autoSetupMCP",
	"DetectGitProviderCLIs",
	"discoverProjects",
	"PrewarmMobileProjects",
	"StartMobileProjectPeriodicRefresh",
	"cleanOldSessions",
	"StartLocalRetentionLoop",
	"EnsureTmuxInstalled",
	"EnsureChromeInstalled",
	"NewTmuxManager",
	"refreshYaverModelDefaultsLoop",
	"autoHydrateGitCredentialsOnManagedBox",
	"resumeCIRunnersOnBoot",
	"maybeRunProvisionPostClaim",
	"RefreshPackageRegistry",
	"StartRelayPasswordSmoke",
	"NewRelayBusTransport",
	"NewLANBusTransport",
	"NewWebSocketAccessTransport",
	"NewMQTTAccessTransport",
	"startAccessRequestConsumer",
	"StartPeerHeartbeat",
	"httpServer.scheduler.Start",
	"StartConvexStateSync",
	"NewFeedbackManager",
	"NewDesignReferenceManager",
	"NewContainerRunner",
	"NewTodoListManager",
	"NewAutopilotManager",
	"httpServer.companion.Reconcile",
	"cleanStaleMeshArtifacts",
	"httpServer.autoEnableMesh",
	"taskMgr.GenerateSummaryText",
	"chatBot.Start",
	"startSSHControlServerIfEnabled",
	"StartHeartbeatWatcher",
	"StartJobQueue",
	"registerBuiltinJobHandlers",
	"StartRelaySourceWorker",
	"StartFeedbackWorkWorker",
	"relayMgr.applyRelayServers",
	"relayMgr.watchConfig",
	"relayMgr.healthCheckLoop",
}

func TestBoxServeStartsNoOldProduct(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "main.go", nil, 0)
	if err != nil {
		t.Fatalf("parse main.go: %v", err)
	}
	var serve *ast.FuncDecl
	for _, d := range file.Decls {
		if fn, ok := d.(*ast.FuncDecl); ok && fn.Recv == nil && fn.Name.Name == "runServe" {
			serve = fn
		}
	}
	if serve == nil {
		t.Fatal("runServe not found in main.go")
	}

	forbidden := map[string]bool{}
	for _, n := range oldStartupsNeverOnABox {
		forbidden[n] = true
	}

	var walk func(n ast.Node, guarded bool)
	walk = func(n ast.Node, guarded bool) {
		ast.Inspect(n, func(c ast.Node) bool {
			if c == nil {
				return false
			}
			if ifs, ok := c.(*ast.IfStmt); ok && c != n {
				if ifs.Init != nil {
					walk(ifs.Init, guarded)
				}
				walk(ifs.Cond, guarded)
				walk(ifs.Body, guarded || isNotBoxCond(ifs.Cond))
				if ifs.Else != nil {
					walk(ifs.Else, guarded)
				}
				return false
			}
			if call, ok := c.(*ast.CallExpr); ok {
				name := callName(call.Fun)
				if forbidden[name] && !guarded {
					t.Errorf("%s: runServe calls %s outside `if !isYaverBox()`; a box must not start the old product", fset.Position(call.Pos()), name)
				}
			}
			return true
		})
	}
	walk(serve.Body, false)
}

// isNotBoxCond: `!isYaverBox()`, or an && chain with it on either side
// (the body then runs only off a box as well).
func isNotBoxCond(e ast.Expr) bool {
	if p, ok := e.(*ast.ParenExpr); ok {
		return isNotBoxCond(p.X)
	}
	if b, ok := e.(*ast.BinaryExpr); ok && b.Op == token.LAND {
		return isNotBoxCond(b.X) || isNotBoxCond(b.Y)
	}
	u, ok := e.(*ast.UnaryExpr)
	if !ok || u.Op != token.NOT {
		return false
	}
	call, ok := u.X.(*ast.CallExpr)
	return ok && callName(call.Fun) == "isYaverBox"
}

func callName(e ast.Expr) string {
	switch v := e.(type) {
	case *ast.Ident:
		return v.Name
	case *ast.SelectorExpr:
		if x := callName(v.X); x != "" {
			return x + "." + v.Sel.Name
		}
		return v.Sel.Name
	}
	return ""
}
