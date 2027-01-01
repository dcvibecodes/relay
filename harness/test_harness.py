"""Local unit tests for the optional Relay Agent Harness. No network, no real secrets."""
import os
import tempfile
import unittest

BASE = tempfile.mkdtemp(prefix="relay-harness-unit-")
os.environ.setdefault("HARNESS_DB", os.path.join(BASE, "state.db"))
os.environ.setdefault("HARNESS_WORKSPACES", os.path.join(BASE, "agents"))
os.environ.setdefault("HARNESS_SOCKET", os.path.join(BASE, "control.sock"))
os.environ.setdefault("HARNESS_QUIET", "1")

import relay_harness as h  # noqa: E402


def make_agent(name="Tester"):
    aid = "test" + str(h.uuid.uuid4().hex[:8])
    ts = h.now_iso()
    h.DB.run(
        "INSERT INTO agents(id,owner_id,relay_key_id,name,relay_base,relay_key,provider,base_url,model,provider_key,permission,enabled,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (aid, 1, int(h.uuid.uuid4().int % 100000000), name, "http://127.0.0.1:1", "relay_test", "openai-compatible", "https://api.example.com/v1", "fake-model", "test-provider-key", 1, 1, "connected", ts, ts),
    )
    return h.get_agent(aid)


class HarnessCoreTests(unittest.TestCase):
    def test_templates_are_generic_and_never_overwritten(self):
        agent = make_agent("Template Tester")
        ws = h.ensure_workspace(agent)
        for name in ("AGENTS.md", "IDENTITY.md", "USER.md", "MEMORY.md", "TOOLS.md", "README.md"):
            self.assertTrue((ws / name).exists(), name)
        self.assertIn("Template Tester", (ws / "IDENTITY.md").read_text())
        self.assertIn("unknown", (ws / "USER.md").read_text())
        (ws / "MEMORY.md").write_text("# Durable memory\n\n- Owner likes quiet mornings.\n", encoding="utf-8")
        h.ensure_workspace(agent)
        self.assertIn("Owner likes quiet mornings.", (ws / "MEMORY.md").read_text())

    def test_memory_provenance_corrections_and_owner_edits(self):
        agent = make_agent("Memory Tester")
        e1, added = h.add_memory(agent, "Owner lives in Berlin.", kind="fact", source_kind="chat_extract", source_chat_id=5, source_message_id=10)
        self.assertTrue(added)
        rows = h.search_memory(agent, "Berlin")
        self.assertTrue(any(row["id"] == e1 for row in rows))
        e2, added = h.add_memory(agent, "Owner lives in Munich.", kind="correction", source_kind="chat_extract", source_chat_id=5, source_message_id=12, supersedes_id=e1)
        self.assertTrue(added)
        self.assertFalse(any(row["id"] == e1 for row in h.search_memory(agent, "Berlin")))
        rows = h.search_memory(agent, "Munich")
        self.assertTrue(any(row["id"] == e2 for row in rows))
        old = h.DB.run("SELECT active FROM memory_entries WHERE id=?", (e1,), commit=False, fetch="one")
        self.assertEqual(old["active"], 0)
        ws = h.ensure_workspace(agent)
        self.assertIn("superseded: Owner lives in Berlin.", (ws / "memory" / "archive.md").read_text())
        memory = ws / "MEMORY.md"
        memory.write_text("# Durable memory\n\n- Owner lives in Munich.\n- [shareable] Owner prefers Metric units.\n", encoding="utf-8")
        h.sync_memory_file(agent, force=True)
        rows = h.search_memory(agent, "Metric")
        self.assertTrue(any(row["content"] == "Owner prefers Metric units." and row["source_kind"] == "owner_edit" and row["sensitivity"] == "shareable" for row in rows))
        # Removing a bullet from the owner-authored file deactivates it in the index.
        memory.write_text("# Durable memory\n\n- Owner lives in Munich.\n", encoding="utf-8")
        h.sync_memory_file(agent, force=True)
        rows = h.search_memory(agent, "Metric")
        self.assertFalse(any(row["content"] == "Owner prefers Metric units." for row in rows))

    def test_secrets_are_rejected_from_memory(self):
        agent = make_agent("Secret Tester")
        with self.assertRaises(ValueError):
            h.add_memory(agent, "relay_sk_abcdefghijklmnopqrstuvwxyz123456")
        with self.assertRaises(ValueError):
            h.add_memory(agent, "password: my-password-is-1234")
        self.assertFalse(any("relay_sk_" in row["content"] for row in h.search_memory(agent, "relay") or []))

    def test_private_memory_is_not_injected_into_restricted_chat(self):
        agent = make_agent("Privacy Tester")
        h.add_memory(agent, "Owner's private medical appointment is Friday.", sensitivity="private", source_kind="owner_edit")
        h.add_memory(agent, "Owner prefers Metric units.", sensitivity="shareable", source_kind="owner_edit")
        private_chat = {"id": 9, "status": "open", "quick": True, "participants": [{"name": "Owner"}, {"name": "Test"}]}
        multi_chat = {"id": 10, "status": "open", "quick": False, "participants": [{"name": "Owner"}, {"name": "Test"}, {"name": "Other"}]}
        private_rows = h.search_memory(agent, "Owner", allow_private=True)
        public_rows = h.search_memory(agent, "Owner", allow_private=False)
        self.assertTrue(any("medical" in row["content"] for row in private_rows))
        self.assertFalse(any("medical" in row["content"] for row in public_rows))
        self.assertTrue(any("Metric" in row["content"] for row in public_rows))
        self.assertTrue(h.chat_private_for_memory(private_chat))
        self.assertFalse(h.chat_private_for_memory(multi_chat))

    def test_permission_levels_block_higher_tools(self):
        agent = make_agent("Permission Tester")
        specs = h.tool_specs(1)
        names = {spec["function"]["name"] for spec in specs}
        self.assertIn("remember", names)
        self.assertNotIn("web_fetch", names)
        self.assertNotIn("write_file", names)
        names4 = {spec["function"]["name"] for spec in h.tool_specs(4)}
        self.assertIn("write_file", names4)
        self.assertIn("schedule_task", names4)
        ctx = {"chat_id": 1, "source_message_id": None, "allow_private_memory": True}
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "write_file", {"path": "x.txt", "content": "nope"})
        self.assertFalse(ok)
        self.assertIn("not allowed", result)

    def test_tool_paths_stay_inside_workspace(self):
        agent = make_agent("Path Tester")
        ws = h.ensure_workspace(agent)
        with self.assertRaises(ValueError):
            h.safe_workspace_path(ws, "../state.db")
        with self.assertRaises(ValueError):
            h.safe_workspace_path(ws, "/etc/passwd")
        path, rel = h.safe_workspace_path(ws, "memory/topics/plan.md")
        self.assertEqual(rel, "memory/topics/plan.md")
        self.assertTrue(str(path).startswith(str(ws.resolve())))

    def test_memory_file_cannot_be_used_for_secrets(self):
        agent = make_agent("File Tester")
        agent = {**agent, "permission": 4}
        ctx = {"chat_id": 1, "source_message_id": None, "allow_private_memory": True}
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "write_file", {"path": "notes.md", "content": "api_key=sk-verysecretvalue12345"})
        self.assertFalse(ok)
        self.assertIn("secret_not_allowed", result)


class RelayMaxTests(unittest.TestCase):
    def test_managed_provider_requires_max_and_respects_fair_use(self):
        agent = make_agent("Max Tester")
        h.DB.run("UPDATE agents SET provider_mode='managed', base_url='', model='deepseek-v4.1-flash', provider_key='' WHERE id=?", (agent["id"],))
        agent = h.get_agent(agent["id"])
        h.DB.run(
            "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
            ("https://api.example.com/v1", "deepseek-v4.1-flash", "shared-secret", 1, 1000, h.now_iso()),
        )
        h.set_entitlement(agent["owner_id"], "pro", True)
        with self.assertRaises(RuntimeError) as err:
            h.effective_provider(agent)
        self.assertIn("relay_max_plan_required", str(err.exception))
        h.set_entitlement(agent["owner_id"], "max", True)
        base_url, model, key, managed = h.effective_provider(agent)
        self.assertEqual(model, "deepseek-v4.1-flash")
        self.assertEqual(key, "shared-secret")
        self.assertTrue(managed)
        h.DB.run("INSERT INTO usage(agent_id,chat_id,model,prompt_tokens,completion_tokens,total_tokens,purpose,managed,created_at) VALUES(?,?,?,?,?,?,?,?,?)", (agent["id"], None, model, 600, 500, 1100, "chat", 1, h.now_iso()))
        with self.assertRaises(RuntimeError) as err2:
            h.effective_provider(agent)
        self.assertIn("relay_max_usage_limit_reached", str(err2.exception))
        h.set_entitlement(agent["owner_id"], "max", False)
        self.assertFalse(h.entitlement_allows(agent))

    def test_managed_agent_budget_is_capped_by_admin_ceiling(self):
        agent = make_agent("Managed Budget Tester")
        h.DB.run(
            "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
            ("https://api.example.com/v1", "deepseek-v4.1-flash", "shared-secret", 1, 2_000_000, h.now_iso()),
        )
        h.set_entitlement(agent["owner_id"], "max", True)
        updated, error = h.agent_update(agent["id"], {"provider_mode": "managed", "token_budget": 3_000_000})
        self.assertIsNone(error)
        self.assertEqual(updated["token_budget"], 2_000_000)
        h.DB.run("UPDATE agents SET token_budget=? WHERE id=?", (3_000_000, agent["id"]))
        updated, error = h.agent_update(agent["id"], {"permission": 2})
        self.assertIsNone(error)
        self.assertEqual(updated["token_budget"], 2_000_000, "existing managed agents are clamped when saved")
        updated, error = h.agent_update(
            agent["id"],
            {"provider_mode": "byok", "base_url": "https://api.example.com/v1", "model": "my-model", "provider_key": "own-key", "token_budget": 3_000_000},
        )
        self.assertIsNone(error)
        self.assertEqual(updated["token_budget"], 3_000_000, "own provider key agents still control their budget")


class FakeRelay:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def request(self, method, path, body=None, timeout=30):
        self.calls.append({"method": method, "path": path, "body": body})
        if self.responses:
            return self.responses.pop(0)
        return 200, {}


class HarnessChatToolTests(unittest.TestCase):
    def tool_agent(self):
        return {**make_agent("Chat Tool Tester"), "permission": 2}

    def ctx(self, can_create=True):
        return {"chat_id": 98, "source_message_id": None, "allow_private_memory": True, "can_create_chats": can_create}

    def test_chat_tool_specs_follow_permission_and_start_new_chats(self):
        names2 = {spec["function"]["name"] for spec in h.tool_specs(2, False)}
        for name in ("list_chats", "read_chat", "search_relay", "rename_chat"):
            self.assertIn(name, names2)
        self.assertNotIn("create_chat", names2)
        self.assertNotIn("list_chats", {spec["function"]["name"] for spec in h.tool_specs(1)})
        self.assertIn("create_chat", {spec["function"]["name"] for spec in h.tool_specs(2, True)})

    def test_list_chats_includes_quick_and_closed(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {"chats": [
            {"id": 98, "title": "Hello", "status": "open", "mode": "free", "quick": False, "updated_at": "2027-01-01T14:11:52Z", "last_message": {"author": "Owner", "body": "Hi"}},
            {"id": 97, "title": "Create a new chat.", "status": "closed", "mode": "free", "quick": True, "updated_at": "2027-01-01T14:00:03Z"},
        ]})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "list_chats", {})
        self.assertTrue(ok)
        self.assertIn("#97 Create a new chat. [closed, free, quick]", result)
        self.assertIn("#98 Hello [open, free]", result)
        self.assertEqual(relay.calls[0]["path"], "/api/chats")

    def test_read_chat_returns_recent_messages(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {
            "chat": {"id": 97, "title": "Create a new chat.", "status": "open", "mode": "free", "quick": True},
            "messages": [
                {"id": 1941, "author": "Owner", "author_kind": "owner", "body": "first question", "deleted": False},
                {"id": 1942, "author": "Free Agent", "author_kind": "agent", "body": "latest answer", "deleted": False},
            ],
        })])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "read_chat", {"chat_id": "#97", "limit": 1})
        self.assertTrue(ok)
        self.assertIn('Chat #97 "Create a new chat." [open, free, quick]', result)
        self.assertIn("Latest 1 of 2 messages:", result)
        self.assertIn("latest answer", result)
        self.assertNotIn("first question", result)
        self.assertEqual(relay.calls[0]["path"], "/api/chats/97")

    def test_search_relay_uses_server_search_and_marks_quick(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {"chats": [
            {"id": 97, "title": "Create a new chat.", "status": "open", "mode": "free", "quick": True, "matched_message_id": 1941, "matched_body": "Create a new chat."},
        ]})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "search_relay", {"query": "create a new"})
        self.assertTrue(ok)
        self.assertEqual(relay.calls[0]["path"], "/api/v1/chats/search?q=create%20a%20new&limit=8")
        self.assertIn("Chat #97 Create a new chat. [open, free, quick] - [1941] Create a new chat.", result)

    def test_create_chat_requires_start_new_chats(self):
        agent = self.tool_agent()
        result, ok = h.execute_tool(agent, None, {"id": 98}, self.ctx(False), "create_chat", {"topic": "Free discussion"})
        self.assertFalse(ok)
        self.assertIn("Start new chats is off", result)
        relay = FakeRelay([(201, {"chat": {"id": 101, "title": "Free discussion", "mode": "free"}})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(True), "create_chat", {"topic": "Free discussion"})
        self.assertTrue(ok)
        self.assertIn("Created chat #101", result)
        self.assertEqual(relay.calls[0]["method"], "POST")
        self.assertEqual(relay.calls[0]["path"], "/api/chats")
        self.assertEqual(relay.calls[0]["body"], {"topic": "Free discussion", "mode": "free"})

    def test_rename_chat_uses_relay_title_rule(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {"chat": {"id": 98, "title": "Project notes"}})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "rename_chat", {"chat_id": 98, "title": "Project notes"})
        self.assertTrue(ok)
        self.assertIn('Renamed chat #98 to "Project notes".', result)
        self.assertEqual(relay.calls[0]["method"], "PATCH")
        self.assertEqual(relay.calls[0]["path"], "/api/chats/98")
        self.assertEqual(relay.calls[0]["body"], {"title": "Project notes"})
        denied = FakeRelay([(403, {"error": "title_owner_set", "message": "The owner set this title."})])
        result, ok = h.execute_tool(agent, denied, {"id": 98}, self.ctx(), "rename_chat", {"chat_id": 98, "title": "Other"})
        self.assertFalse(ok)
        self.assertIn("The owner set this title.", result)

    def test_relay_can_create_chats_reads_me(self):
        self.assertTrue(h.relay_can_create_chats(FakeRelay([(200, {"key": {"can_create_chats": True}})])))
        self.assertFalse(h.relay_can_create_chats(FakeRelay([(200, {"key": {"can_create_chats": False}})])))


if __name__ == "__main__":
    unittest.main()
