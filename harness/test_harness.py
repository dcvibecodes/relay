"""Local unit tests for the optional Relay Agent Harness. No network, no real secrets."""
import copy
import http.client
import io
import json
import os
import socket
import tempfile
import threading
import time
import unittest
import urllib.error
from unittest import mock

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
        self.assertIn("default_model_not_allowed", str(err.exception))
        h.set_entitlement(agent["owner_id"], "max", True)
        base_url, model, key, managed = h.effective_provider(agent)
        self.assertEqual(model, "deepseek-v4.1-flash")
        self.assertEqual(key, "shared-secret")
        self.assertTrue(managed)
        h.DB.run("INSERT INTO usage(agent_id,chat_id,model,prompt_tokens,completion_tokens,total_tokens,purpose,managed,created_at) VALUES(?,?,?,?,?,?,?,?,?)", (agent["id"], None, model, 600, 500, 1100, "chat", 1, h.now_iso()))
        with self.assertRaises(RuntimeError) as err2:
            h.effective_provider(agent)
        self.assertIn("default_model_allowance_reached", str(err2.exception))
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
        self.assertIsNotNone(error)
        self.assertEqual(error[1]["error"], "default_model_agent_limit", "users cannot add another Default model agent")
        h.DB.run("UPDATE agents SET provider_mode='managed', base_url='', model=?, provider_key='', token_budget=? WHERE id=?", ("deepseek-v4.1-flash", 3_000_000, agent["id"]))
        updated, error = h.agent_update(agent["id"], {"token_budget": 3_000_000})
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

    def test_only_one_default_model_agent_and_no_switching_into_default_model(self):
        owner = int(h.uuid.uuid4().int % 900000000) + 1000
        first = make_agent("Default agent")
        h.DB.run("UPDATE agents SET owner_id=?, provider_mode='managed', base_url='', model='', provider_key='' WHERE id=?", (owner, first["id"]))
        h.DB.run(
            "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
            ("https://provider.example/v1", "m", "k", 1, 0, h.now_iso()),
        )
        h.set_entitlement(owner, "max", True, True, {"own_model_allowed": True, "harness_source": "plan", "default_source": "plan", "allowance_kind": "monthly", "allowance_limit": 20000000})
        second = make_agent("Own Agent")
        h.DB.run("UPDATE agents SET owner_id=? WHERE id=?", (owner, second["id"]))
        updated, error = h.agent_update(second["id"], {"provider_mode": "managed"})
        self.assertIsNotNone(error)
        self.assertEqual(error[1]["error"], "default_model_agent_limit")
        # Editing an existing legacy Default model agent remains allowed.
        updated, error = h.agent_update(first["id"], {"provider_mode": "managed", "permission": 2, "token_budget": 1000})
        self.assertIsNone(error)
        self.assertEqual(updated["permission"], 2)
        # Own-model agent keeps working and can be edited on Max.
        updated, error = h.agent_update(second["id"], {"base_url": "https://own.example/v1", "model": "own", "permission": 2})
        self.assertIsNone(error)


class FakeRelay:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def request(self, method, path, body=None, timeout=30):
        self.calls.append({"method": method, "path": path, "body": copy.deepcopy(body)})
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
        body = relay.calls[0]["body"]
        self.assertEqual({k: v for k, v in body.items() if k != "client_token"}, {"topic": "Free discussion", "mode": "free"})
        self.assertTrue(body["client_token"].startswith("harness-"))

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



class RouteRelay:
    def __init__(self, routes):
        self.routes = routes
        self.calls = []

    def request(self, method, path, body=None, timeout=30):
        self.calls.append({"method": method, "path": path, "body": copy.deepcopy(body)})
        for (want_method, prefix), response in self.routes:
            if method == want_method and path.startswith(prefix):
                if callable(response):
                    return response(body)
                return response
        return 200, {}

    def presence(self, chat_id, state, activity=""):
        return self.request("POST", "/api/presence", {"chat_id": chat_id, "state": state, "activity": activity})

    def ack(self, chat_id, message_id):
        return self.request("POST", f"/api/chats/{chat_id}/ack", {"up_to_message_id": int(message_id)})


def chat_detail(chat_id=99, messages=None, owner_title=False, mode="free", title="Topic"):
    return {
        "chat": {
            "id": chat_id,
            "title": title,
            "status": "open",
            "mode": mode,
            "quick": False,
            "title_owner_set": owner_title,
            "participants": [{"id": 1, "name": "Owner"}, {"id": 2, "name": "Agent"}],
        },
        "messages": messages or [],
        "attention": [],
    }


class HarnessReplyAndOrchestratorFixTests(unittest.TestCase):
    def test_quote_message_tool_validates_same_chat_and_does_not_audit_bodies(self):
        agent = {**make_agent("Quote Tool Tester"), "permission": 1}
        ctx = {
            "chat_id": 99,
            "source_message_id": None,
            "allow_private_memory": True,
            "messages": [
                {"id": 5, "deleted": False, "body": "private older question text"},
                {"id": 6, "deleted": True, "body": "deleted private text"},
            ],
            "quote_target_id": None,
        }
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "quote_message", {"message_id": 5})
        self.assertTrue(ok)
        self.assertEqual(ctx["quote_target_id"], 5)
        self.assertNotIn("private older question", result)
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "quote_message", {"message_id": 6})
        self.assertFalse(ok)
        self.assertIn("quote_target_unavailable", result)
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "quote_message", {"message_id": 777})
        self.assertFalse(ok)
        self.assertIn("quote_target_unavailable", result)
        rows = h.DB.run("SELECT target,result,error FROM audit WHERE agent_id=?", (agent["id"],), commit=False, fetch="all")
        blob = " ".join(str(row.get(k) or "") for row in rows for k in ("target", "result", "error"))
        self.assertNotIn("private older question", blob)
        self.assertNotIn("deleted private", blob)

    def test_post_reply_defaults_to_no_quote_and_quotes_only_when_explicit(self):
        agent = make_agent("Reply Tester")
        chat = {"id": 99, "title": "Topic", "mode": "free", "title_owner_set": False}
        messages = [
            {"id": 5, "author_kind": "owner", "author": "Owner", "body": "earlier private question", "deleted": False},
            {"id": 10, "author_kind": "owner", "author": "Owner", "body": "latest question", "deleted": False},
        ]
        relay = FakeRelay([(200, chat_detail(99, messages)), (201, {"message": {"id": 11}})])
        message_id = h.post_reply(agent, relay, chat, "Normal answer", None, 10)
        self.assertEqual(message_id, 11)
        post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
        self.assertNotIn("reply_to_message_id", post)
        self.assertIn("title", post)
        first_audit = h.DB.run("SELECT target,result,error FROM audit WHERE agent_id=? ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("quote=none", first_audit["result"])
        self.assertNotIn("Normal answer", " ".join(str(v) for v in first_audit.values()))

        relay2 = FakeRelay([(200, chat_detail(99, messages)), (201, {"message": {"id": 12}})])
        h.post_reply(agent, relay2, chat, "Answer to older", 5, 10)
        post2 = [c for c in relay2.calls if c["method"] == "POST"][0]["body"]
        self.assertEqual(post2["reply_to_message_id"], 5)
        audits = h.DB.run("SELECT tool,target,result,error FROM audit WHERE agent_id=? ORDER BY id", (agent["id"],), commit=False, fetch="all")
        self.assertTrue(any(row["tool"] == "quote_reply" and row["target"] == "message=5" and "used_by_message=12" in (row["result"] or "") for row in audits))
        self.assertTrue(any(row["tool"] == "post_reply" and "quote=5" in (row["result"] or "") for row in audits))
        blob = " ".join(str(v) for row in audits for v in row.values())
        self.assertNotIn("earlier private question", blob)
        self.assertNotIn("latest question", blob)

    def test_post_reply_drops_deleted_or_cross_chat_quote_targets(self):
        agent = make_agent("Drop Quote Tester")
        chat = {"id": 99, "title": "Topic", "mode": "free", "title_owner_set": False}
        messages = [
            {"id": 5, "author_kind": "owner", "body": "deleted parent", "deleted": True},
            {"id": 10, "author_kind": "owner", "body": "latest", "deleted": False},
        ]
        for target in (5, 777):
            relay = FakeRelay([(200, chat_detail(99, messages)), (201, {"message": {"id": 13}})])
            h.post_reply(agent, relay, chat, "Answer", target, 10)
            post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
            self.assertNotIn("reply_to_message_id", post)
        audits = h.DB.run("SELECT tool,target,decision,error FROM audit WHERE agent_id=? AND tool='quote_reply' ORDER BY id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([row["target"] for row in audits], ["message=5", "message=777"])
        self.assertTrue(all(row["decision"] == "dropped" and row["error"] == "quote_target_unavailable" for row in audits))

    def test_post_reply_excludes_orchestrator_opening_and_recovers_title_required(self):
        agent = make_agent("Title Tester")
        chat = {"id": 99, "title": "Opening topic", "mode": "free", "title_owner_set": False}
        orchestrator_messages = [
            {"id": 1, "author_kind": "agent", "author": "Agent", "via": "orchestrator", "body": "Opening topic", "deleted": False},
            {"id": 2, "author_kind": "owner", "author": "Owner", "via": "web", "body": "What is the budget?", "deleted": False},
        ]
        relay = FakeRelay([(200, chat_detail(99, orchestrator_messages)), (201, {"message": {"id": 20}})])
        h.post_reply(agent, relay, chat, "The budget is set.", None, 2)
        post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
        self.assertEqual(post.get("title"), "What is the budget?")
        self.assertEqual(len(post["title"]), 19)

        # Deleting the first agent message does not make the chat provisional again.
        deleted_messages = [
            {"id": 3, "author_kind": "agent", "author": "Agent", "via": "api", "body": "old", "deleted": True},
            {"id": 4, "author_kind": "owner", "author": "Owner", "via": "web", "body": "Again?", "deleted": False},
        ]
        deleted_detail = chat_detail(99, deleted_messages)
        deleted_detail["chat"]["title_initialized"] = True
        relay_del = FakeRelay([(200, deleted_detail), (201, {"message": {"id": 21}})])
        h.post_reply(agent, relay_del, chat, "Yes.", None, 4)
        self.assertNotIn("title", [c for c in relay_del.calls if c["method"] == "POST"][0]["body"])

        # A legacy server without title_initialized still uses message history as a fallback.
        legacy_detail = chat_detail(99, deleted_messages)
        relay_legacy = FakeRelay([(200, legacy_detail), (201, {"message": {"id": 25}})])
        h.post_reply(agent, relay_legacy, chat, "Yes.", None, 4)
        self.assertIn("title", [c for c in relay_legacy.calls if c["method"] == "POST"][0]["body"])

        # Forced title_required when no title was sent: retry once with a valid generated title, same idempotency token.
        existing_agent = [
            {"id": 8, "author_kind": "agent", "author": "Agent", "via": "api", "body": "earlier", "deleted": False},
            {"id": 9, "author_kind": "owner", "author": "Owner", "via": "web", "body": "Follow up question", "deleted": False},
        ]
        relay_retry = FakeRelay([
            (200, chat_detail(99, existing_agent)),
            (400, {"error": "title_required"}),
            (201, {"message": {"id": 22}}),
        ])
        h.post_reply(agent, relay_retry, chat, "Here is the follow up.", None, 9)
        posts = [c["body"] for c in relay_retry.calls if c["method"] == "POST"]
        self.assertEqual(len(posts), 2)
        self.assertNotIn("title", posts[0])
        self.assertEqual(posts[1]["title"], "Follow up question")
        self.assertEqual(posts[0]["client_token"], posts[1]["client_token"])
        self.assertNotIn("reply_to_message_id", posts[0])

        # invalid_title: drop the supplied title first, then recover title_required with the generated title.
        relay_invalid = FakeRelay([
            (200, chat_detail(99, orchestrator_messages)),
            (400, {"error": "invalid_title"}),
            (400, {"error": "title_required"}),
            (201, {"message": {"id": 23}}),
        ])
        h.post_reply(agent, relay_invalid, chat, "Answer", None, 2)
        posts_invalid = [c["body"] for c in relay_invalid.calls if c["method"] == "POST"]
        self.assertEqual(len(posts_invalid), 3)
        self.assertIn("title", posts_invalid[0])
        self.assertNotIn("title", posts_invalid[1])
        self.assertIn("title", posts_invalid[2])
        self.assertTrue(all(p["client_token"] == posts_invalid[0]["client_token"] for p in posts_invalid))

    def test_post_reply_respects_owner_title(self):
        agent = make_agent("Owner Title Tester")
        chat = {"id": 99, "title": "Owner named this", "mode": "free", "title_owner_set": True}
        detail = chat_detail(99, [{"id": 2, "author_kind": "owner", "body": "Hello", "deleted": False}], owner_title=True, title="Owner named this")
        relay = FakeRelay([(200, detail), (201, {"message": {"id": 24}})])
        h.post_reply(agent, relay, chat, "Hi", None, 2)
        post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
        self.assertNotIn("title", post)

    def test_process_chat_no_quote_default_explicit_quote_and_failed_post_does_not_ack(self):
        msgs = [
            {"id": 5, "author_kind": "owner", "body": "older question", "deleted": False},
            {"id": 10, "author_kind": "owner", "body": "latest question", "deleted": False},
        ]
        agent_a = {**make_agent("Process Chat Tester A"), "permission": 1}
        detail_a = chat_detail(99, msgs)
        detail_a["chat"]["quick"] = True
        routes = [
            (("GET", "/api/chats/99"), (200, detail_a)),
            (("POST", "/api/chats/99/messages"), (201, {"message": {"id": 30}})),
        ]
        relay = RouteRelay(routes)
        stat_a = {"id": 99, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Normal answer", None)):
            result = h.process_chat(agent_a, relay, stat_a)
        self.assertTrue(result)
        post = [c for c in relay.calls if c["path"] == "/api/chats/99/messages"][0]["body"]
        self.assertNotIn("reply_to_message_id", post)
        self.assertNotIn("title", post, "Quick Chats never require a saved title")
        self.assertTrue(any(c["path"] == "/api/chats/99/ack" for c in relay.calls))
        queue = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=99 ORDER BY message_id", (agent_a["id"],), commit=False, fetch="all")
        self.assertEqual([row["message_id"] for row in queue], [5, 10])
        self.assertTrue(all(row["status"] == "completed" and row["reply_message_id"] == 30 for row in queue))

        agent_b = {**make_agent("Process Chat Tester B"), "permission": 1}
        detail_b = chat_detail(98, msgs)
        detail_b["chat"]["quick"] = True
        relay2 = RouteRelay([
            (("GET", "/api/chats/98"), (200, detail_b)),
            (("POST", "/api/chats/98/messages"), (201, {"message": {"id": 31}})),
        ])
        stat_b = {"id": 98, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Answer older", 5)):
            h.process_chat(agent_b, relay2, stat_b)
        post2 = [c for c in relay2.calls if c["path"] == "/api/chats/98/messages"][0]["body"]
        self.assertEqual(post2["reply_to_message_id"], 5)

        agent_c = {**make_agent("Process Chat Tester C"), "permission": 1}
        detail_c = chat_detail(97, msgs)
        detail_c["chat"]["quick"] = True
        failing = RouteRelay([
            (("GET", "/api/chats/97"), (200, detail_c)),
            (("POST", "/api/chats/97/messages"), (400, {"error": "bad_request"})),
        ])
        stat_c = {"id": 97, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Reply", None)):
            result_c = h.process_chat(agent_c, failing, stat_c)
        self.assertEqual(result_c, "backoff")
        self.assertFalse(any("/ack" in c["path"] for c in failing.calls), "failed post must not ack the owner message")
        self.assertTrue(any(c["path"] == "/api/chats/97/messages" for c in failing.calls))
        self.assertTrue(h.chat_backoff_active(agent_c["id"], 97))
        self.assertTrue(any(r["tool"] == "post_reply" and r["decision"] == "error" for r in h.DB.run("SELECT tool,decision FROM audit WHERE agent_id=?", (agent_c["id"],), commit=False, fetch="all")))

    def test_no_results_stops_web_tool_loop_and_forces_repair_reply(self):
        agent = {**make_agent("Empty Reply Tester"), "permission": 2}
        ctx = {"chat_id": 99, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        with mock.patch.object(h, "web_search_text", return_value=[]):
            result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "web_search", {"query": "one"})
            self.assertTrue(ok)
            self.assertIn("No search results found", result)
            self.assertEqual(ctx.get("failed_lookups"), 1)
            self.assertFalse(ctx.get("stop_tools"))
            result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "web_search", {"query": "two"})
            self.assertTrue(ok)
            self.assertIn("failed twice", result)
            self.assertEqual(ctx.get("failed_lookups"), 2)
            self.assertTrue(ctx.get("stop_tools"))

        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 99, "title": "Topic", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 10, "author_kind": "owner", "author": "Owner", "body": "Check again on the web.", "deleted": False}]
        call_messages = [
            ({"content": "", "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "web_search", "arguments": '{"query":"one"}'}},
                {"id": "c2", "type": "function", "function": {"name": "web_search", "arguments": '{"query":"two"}'}},
            ]}, {"total_tokens": 10}),
            ({"content": "", "tool_calls": []}, {"total_tokens": 5}),
            ({"content": "I couldn't refresh the web results, but my previous answer stands."}, {"total_tokens": 7}),
        ]
        with mock.patch.object(h, "web_search_text", return_value=[]), mock.patch.object(h, "provider_chat", side_effect=call_messages) as mocked:
            reply, quote = h.run_tools_and_reply(agent, relay, chat, messages)
        self.assertIn("previous answer stands", reply)
        self.assertIsNone(quote)
        self.assertEqual(mocked.call_count, 3)
        self.assertIsNotNone(mocked.call_args_list[0].kwargs.get("tools"))
        self.assertIsNone(mocked.call_args_list[1].kwargs.get("tools"))
        self.assertIsNone(mocked.call_args_list[2].kwargs.get("tools"))
        repair_messages = mocked.call_args_list[2].args[1]
        self.assertIn("Do not call any tool", repair_messages[-1]["content"])

    def test_empty_model_reply_uses_text_fallback_instead_of_failing(self):
        agent = {**make_agent("Fallback Reply Tester"), "permission": 1}
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 99, "title": "Topic", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 10, "author_kind": "owner", "author": "Owner", "body": "Can you respond?", "deleted": False}]
        calls = [({"content": ""}, {"total_tokens": 3}), ({"content": ""}, {"total_tokens": 2})]
        with mock.patch.object(h, "provider_chat", side_effect=calls) as mocked:
            reply, quote = h.run_tools_and_reply(agent, relay, chat, messages)
        self.assertIn("couldn't finish that reply", reply)
        self.assertIsNone(quote)
        self.assertEqual(mocked.call_count, 2)

    def test_chat_failure_backoff_skips_work_and_is_visible(self):
        agent = make_agent("Backoff Tester")
        count, delay, next_at = h.record_chat_failure(agent, 99, "relay_post_failed_400: title_required")
        self.assertEqual((count, delay), (1, 30))
        self.assertTrue(h.chat_backoff_active(agent["id"], 99))
        row = h.DB.run("SELECT last_error,error_count,next_attempt_at FROM chat_state WHERE agent_id=? AND chat_id=99", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(row["last_error"], "Relay needs a valid chat title before this reply can be posted.")
        self.assertEqual(row["error_count"], 1)
        self.assertTrue(row["next_attempt_at"])
        agent_row = h.get_agent(agent["id"])
        self.assertIn("chat #99", agent_row["last_error"])
        self.assertIn("next try", agent_row["last_error"])
        self.assertNotIn("relay_post_failed", agent_row["last_error"])
        audit_row = h.DB.run("SELECT error FROM audit WHERE agent_id=? AND tool='chat_error' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(audit_row["error"], "relay_post_failed_400: title_required")
        relay = FakeRelay([])
        result = h.process_chat(agent, relay, {"id": 99, "status": "open", "quick": True, "mode": "free", "your_turn": True})
        self.assertEqual(result, "backoff")
        self.assertEqual(relay.calls, [], "backoff avoids model/tool and network work")
        count2, delay2, _ = h.record_chat_failure(agent, 99, "again")
        self.assertEqual((count2, delay2), (2, 60))
        h.clear_chat_failure(agent["id"], 99)
        self.assertFalse(h.chat_backoff_active(agent["id"], 99))
        self.assertEqual(h.get_agent(agent["id"])["last_error"], "")

    def test_chat_creation_guidance_and_validation(self):
        guidance = h.chat_creation_guidance()
        self.assertIn("ask one short question", guidance)
        self.assertIn("saved free chat with just the owner and you", guidance)
        self.assertIn("turn-based chat with named agents", guidance)
        self.assertIn("free group chat with named agents", guidance)
        self.assertIn("Do not offer a turn-based chat with only the owner and you", guidance)
        self.assertIn("just create it", guidance)
        self.assertIn("Create more than one chat only when the owner explicitly asks", guidance)
        self.assertIn("report its number, mode and participants", guidance)
        specs = {spec["function"]["name"]: spec["function"]["description"] for spec in h.tool_specs(2, True)}
        self.assertIn("ask one short question", specs["create_chat"])
        self.assertIn("Do not create more than one chat", specs["create_chat"])
        agent = make_agent("Creation Guidance Tester")
        chat = {"id": 99, "title": "Topic", "mode": "free", "quick": False, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        system_on, _ = h.build_context(agent, None, chat, [], can_create_chats=True)
        system_off, _ = h.build_context(agent, None, chat, [], can_create_chats=False)
        self.assertIn("## Creating chats", system_on)
        self.assertNotIn("## Creating chats", system_off)
        self.assertIn("Normal replies do not quote", system_on)
        self.assertIn("Normal replies do not quote", system_off)

        tool_agent = {**make_agent("Creation Tool Tester"), "permission": 2}
        ctx = {"chat_id": 98, "source_message_id": 1941, "allow_private_memory": True, "can_create_chats": True, "self_name": tool_agent["name"], "self_key_id": 5}
        result, ok = h.execute_tool(tool_agent, None, {"id": 98}, ctx, "create_chat", {"topic": "Plan", "mode": "turn"})
        self.assertFalse(ok)
        self.assertIn("turn_chat_needs_second_agent", result)
        result, ok = h.execute_tool(tool_agent, None, {"id": 98}, ctx, "create_chat", {"topic": "Plan", "mode": "turn", "participants": [tool_agent["name"]]})
        self.assertFalse(ok)
        self.assertIn("turn_chat_needs_second_agent", result)

        fake = FakeRelay([(201, {"chat": {"id": 103, "title": "Plan", "mode": "free", "participants": [{"id": 5, "name": tool_agent["name"]}]}})])
        result, ok = h.execute_tool(tool_agent, fake, {"id": 98}, ctx, "create_chat", {"topic": "Plan"})
        self.assertTrue(ok)
        self.assertIn("Created chat #103", result)
        self.assertIn("mode: free", result)
        self.assertIn("participants: " + tool_agent["name"], result)
        payload = fake.calls[0]["body"]
        self.assertEqual(payload["mode"], "free")
        self.assertNotIn("participants", payload)
        self.assertTrue(payload["client_token"].startswith("harness-"))

        fake_turn = FakeRelay([(201, {"chat": {"id": 104, "title": "Plan", "mode": "turn", "participants": [{"id": 5, "name": tool_agent["name"]}, {"id": 6, "name": "Muse"}]}})])
        result, ok = h.execute_tool(tool_agent, fake_turn, {"id": 98}, ctx, "create_chat", {"topic": "Plan", "mode": "turn", "participants": ["Muse"], "who_starts": "Muse"})
        self.assertTrue(ok)
        self.assertIn("Created chat #104", result)
        self.assertIn("mode: turn", result)
        self.assertIn("participants: " + tool_agent["name"] + ", Muse", result)
        payload = fake_turn.calls[0]["body"]
        self.assertEqual(payload["mode"], "turn")
        self.assertEqual(payload["participants"], ["Muse"])
        self.assertEqual(payload["who_starts"], "Muse")

        # Same request retry or restart uses the same idempotency token.
        fake_again = FakeRelay([(200, {"duplicate": True, "chat": {"id": 104, "title": "Plan", "mode": "turn", "participants": [{"id": 5, "name": tool_agent["name"]}, {"id": 6, "name": "Muse"}]}})])
        result, ok = h.execute_tool(tool_agent, fake_again, {"id": 98}, ctx, "create_chat", {"topic": "Plan", "mode": "turn", "participants": ["Muse"], "who_starts": "Muse"})
        self.assertTrue(ok)
        self.assertEqual(fake_again.calls[0]["body"]["client_token"], payload["client_token"])



class HarnessBurstQueueTests(unittest.TestCase):
    def test_five_back_to_back_messages_batch_into_one_reply_with_queued_presence(self):
        agent = make_agent("Burst Queue Tester")
        h.DB.run("UPDATE agents SET owner_id=2, permission=1 WHERE id=?", (agent["id"],))
        agent = h.get_agent(agent["id"])
        detail = chat_detail(120, [
            {"id": 10, "author_kind": "owner", "body": "First question?", "deleted": False},
            {"id": 11, "author_kind": "owner", "body": "Second question?", "deleted": False},
            {"id": 12, "author_kind": "owner", "body": "Third question?", "deleted": False},
            {"id": 13, "author_kind": "owner", "body": "Fourth question?", "deleted": False},
            {"id": 14, "author_kind": "owner", "body": "Fifth and newest question?", "deleted": False},
        ])
        detail["chat"]["quick"] = True
        relay = RouteRelay([
            (("GET", "/api/chats/120"), (200, detail)),
            (("POST", "/api/chats/120/messages"), (201, {"message": {"id": 100}})),
        ])
        stat = {"id": 120, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Combined answer to all five", None)) as run_mock, mock.patch.object(h, "extract_after_reply", return_value=None):
            result = h.process_chat(agent, relay, stat)
        self.assertTrue(result)
        self.assertEqual(run_mock.call_count, 1)
        context_messages = run_mock.call_args.args[3]
        self.assertEqual([m["id"] for m in context_messages], [10, 11, 12, 13, 14])
        instruction = run_mock.call_args.kwargs.get("extra_instruction")
        self.assertIn("5 messages back to back", instruction)
        self.assertIn("Do not ignore any message", instruction)
        self.assertIn("newest message has priority", instruction)
        for i in (10, 11, 12, 13, 14):
            self.assertIn(f"message #{i}", instruction)
        posts = [c for c in relay.calls if c["path"] == "/api/chats/120/messages"]
        self.assertEqual(len(posts), 1)
        self.assertNotIn("reply_to_message_id", posts[0]["body"])
        queue = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=120 ORDER BY message_id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([row["message_id"] for row in queue], [10, 11, 12, 13, 14])
        self.assertTrue(all(row["status"] == "completed" and row["reply_message_id"] == 100 for row in queue))
        acks = [c for c in relay.calls if c["path"] == "/api/chats/120/ack"]
        self.assertEqual(acks[-1]["body"]["up_to_message_id"], 14)
        self.assertTrue(any(c["path"] == "/api/presence" and c["body"].get("activity") == "replying to 5 queued messages" for c in relay.calls))
        self.assertTrue(any(c["path"] == "/api/presence" and c["body"].get("state") == "idle" for c in relay.calls))

    def test_newer_owner_message_supersedes_stale_work_and_answers_combined_batch(self):
        agent = {**make_agent("Supersede Queue Tester"), "permission": 1}
        detail = chat_detail(121, [{"id": 20, "author_kind": "owner", "body": "Check again on the web.", "deleted": False}])
        detail["chat"]["quick"] = True
        relay = RouteRelay([
            (("GET", "/api/chats/121"), (200, detail)),
            (("POST", "/api/chats/121/messages"), (201, {"message": {"id": 101}})),
        ])
        stat = {"id": 121, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        calls = []

        def fake_run(*args, **kwargs):
            calls.append((args, kwargs))
            if len(calls) == 1:
                detail["messages"].append({"id": 21, "author_kind": "owner", "body": "Can you respond?", "deleted": False})
                return "Stale web answer", None
            return "Fresh combined answer", None

        with mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run), mock.patch.object(h, "extract_after_reply", return_value=None):
            result = h.process_chat(agent, relay, stat)
        self.assertTrue(result)
        self.assertEqual(len(calls), 2)
        second_context = calls[1][0][3]
        self.assertEqual([m["id"] for m in second_context], [20, 21])
        second_instruction = calls[1][1].get("extra_instruction")
        self.assertIn("2 messages back to back", second_instruction)
        self.assertIn("Can you respond?", second_instruction)
        posts = [c for c in relay.calls if c["path"] == "/api/chats/121/messages"]
        self.assertEqual(len(posts), 1, "stale reply must not post")
        self.assertEqual(posts[0]["body"]["body"], "Fresh combined answer")
        queue = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=121 ORDER BY message_id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([(r["message_id"], r["status"], r["reply_message_id"]) for r in queue], [(20, "completed", 101), (21, "completed", 101)])
        audits = h.DB.run("SELECT tool,target,result FROM audit WHERE agent_id=? AND chat_id=121", (agent["id"],), commit=False, fetch="all")
        self.assertTrue(any(r["tool"] == "superseded" and r["target"] == "messages=20" and r["result"] == "newer_owner_message" for r in audits))
        self.assertTrue(any(c["path"] == "/api/chats/121/ack" and c["body"]["up_to_message_id"] == 21 for c in relay.calls))

    def test_run_tools_aborts_before_provider_when_newer_check_reports_new_message(self):
        agent = {**make_agent("Newer Check Tester"), "permission": 1}
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 122, "title": "Topic", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 30, "author_kind": "owner", "author": "Owner", "body": "Older", "deleted": False}]
        with mock.patch.object(h, "provider_chat") as provider:
            with self.assertRaises(h.SupersededReply):
                h.run_tools_and_reply(agent, relay, chat, messages, newer_check=lambda: True)
        self.assertEqual(provider.call_count, 0)

    def test_web_search_and_fetch_dedupe_and_cap(self):
        agent = {**make_agent("Web Dedupe Tester"), "permission": 2}
        ctx = {"chat_id": 123, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        with mock.patch.object(h, "web_search_text", return_value=[{"title": "Result", "url": "https://example.com"}]) as search:
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx, "web_search", {"query": "Shillong Guwahati distance"})
            self.assertTrue(ok)
            self.assertEqual(search.call_count, 1)
            self.assertIn("Result", result)
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx, "web_search", {"query": "  shillong, guwahati distance! "})
            self.assertTrue(ok)
            self.assertEqual(search.call_count, 1)
            self.assertIn("Duplicate web_search skipped", result)
            self.assertEqual(ctx.get("duplicate_lookups"), 1)
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx, "web_search", {"query": "SHILLONG GUWAHATI DISTANCE"})
            self.assertIn("Duplicate web_search skipped", result)
            self.assertEqual(search.call_count, 1)
            self.assertTrue(ctx.get("stop_tools"))

        ctx_fetch = {"chat_id": 123, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        with mock.patch.object(h, "web_fetch_text", return_value="Fetched page body") as fetch:
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx_fetch, "web_fetch", {"url": "https://www.Example.com/a/?x=1"})
            self.assertTrue(ok)
            self.assertEqual(fetch.call_count, 1)
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx_fetch, "web_fetch", {"url": "https://example.com/a?x=1#section"})
            self.assertTrue(ok)
            self.assertEqual(fetch.call_count, 1)
            self.assertIn("Duplicate web_fetch skipped", result)

        ctx_cap = {"chat_id": 123, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        with mock.patch.object(h, "web_search_text", return_value=[{"title": "OK"}]) as capped:
            for index in range(6):
                result, ok = h.execute_tool(agent, None, {"id": 123}, ctx_cap, "web_search", {"query": f"unique query {index}"})
                self.assertTrue(ok)
                self.assertNotIn("limit reached", result)
            result, ok = h.execute_tool(agent, None, {"id": 123}, ctx_cap, "web_search", {"query": "seventh query"})
            self.assertTrue(ok)
            self.assertIn("Web lookup limit reached", result)
            self.assertEqual(capped.call_count, 6)
            self.assertTrue(ctx_cap.get("stop_tools"))

    def test_empty_final_audit_records_finish_reason_and_tool_calls(self):
        agent = {**make_agent("Empty Audit Tester"), "permission": 1}
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 124, "title": "Topic", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 50, "author_kind": "owner", "author": "Owner", "body": "Can you respond?", "deleted": False}]
        responses = [
            ({"content": "", "tool_calls": [{"id": "x", "type": "function", "function": {"name": "remember", "arguments": "{}"}}], "_finish_reason": "tool_calls"}, {"total_tokens": 5}),
            ({"content": "Recovered final answer", "_finish_reason": "stop"}, {"total_tokens": 4}),
        ]
        with mock.patch.object(h, "MAX_TOOL_ROUNDS", 0), mock.patch.object(h, "provider_chat", side_effect=responses):
            reply, quote = h.run_tools_and_reply(agent, relay, chat, messages)
        self.assertEqual(reply, "Recovered final answer")
        self.assertIsNone(quote)
        audit_row = h.DB.run("SELECT tool,target,result FROM audit WHERE agent_id=? AND tool='empty_model_reply' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIsNotNone(audit_row)
        self.assertIn("finish_reason=tool_calls", audit_row["result"])
        self.assertIn("tool_calls=true", audit_row["result"])
        self.assertIn("repair_finish_reason=stop", audit_row["result"])
        self.assertIn("repair_tool_calls=false", audit_row["result"])
        self.assertIn("outcome=repair", audit_row["result"])

    def test_dispatch_resume_after_post_failure_keeps_token_and_no_duplicate_after_restart(self):
        agent = {**make_agent("Dispatch Resume Tester"), "permission": 1}
        detail = chat_detail(130, [{"id": 30, "author_kind": "owner", "body": "Persist this reply", "deleted": False}])
        detail["chat"]["quick"] = True
        routes = [
            (("GET", "/api/chats/130"), (200, detail)),
            (("POST", "/api/chats/130/messages"), (500, {"error": "server_error"})),
        ]
        relay = RouteRelay(routes)
        stat = {"id": 130, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Persist reply", None)), mock.patch.object(h, "extract_after_reply", return_value=None):
            result = h.process_chat(agent, relay, stat)
        self.assertEqual(result, "backoff")
        dispatch = h.get_dispatch(agent["id"], 130)
        self.assertIsNotNone(dispatch)
        self.assertEqual(dispatch["body"], "Persist reply")
        self.assertEqual(dispatch["until_message_id"], 30)
        first_post = [c for c in relay.calls if c["path"] == "/api/chats/130/messages"][0]["body"]
        self.assertEqual(first_post["client_token"], dispatch["token"])
        self.assertFalse(any("/ack" in c["path"] for c in relay.calls))
        queue = h.DB.run("SELECT status,last_error FROM message_queue WHERE agent_id=? AND chat_id=130", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(queue["status"], "pending")
        self.assertTrue(queue["last_error"])
        self.assertTrue(h.chat_backoff_active(agent["id"], 130))

        # Simulate backoff expiring and a restart: the saved dispatch is delivered with the same token/body.
        h.DB.run("UPDATE message_queue SET attempts=0, last_error='', next_attempt_at=NULL, last_error_at=NULL WHERE agent_id=? AND chat_id=130", (agent["id"],))
        h.DB.run("UPDATE chat_state SET last_error='', error_count=0, next_attempt_at=NULL, last_error_at=NULL WHERE agent_id=? AND chat_id=130", (agent["id"],))
        routes[1] = (("POST", "/api/chats/130/messages"), (201, {"message": {"id": 102}}))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("must not rerun model when dispatch exists")) as run_mock, mock.patch.object(h, "extract_after_reply", return_value=None):
            result2 = h.process_chat(agent, relay, stat)
        self.assertTrue(result2)
        self.assertEqual(run_mock.call_count, 0)
        posts = [c for c in relay.calls if c["path"] == "/api/chats/130/messages"]
        self.assertEqual(len(posts), 2)
        self.assertEqual(posts[1]["body"]["client_token"], first_post["client_token"])
        self.assertEqual(posts[1]["body"]["body"], first_post["body"])
        self.assertIsNone(h.get_dispatch(agent["id"], 130))
        queue = h.DB.run("SELECT status,reply_message_id,last_error FROM message_queue WHERE agent_id=? AND chat_id=130", (agent["id"],), commit=False, fetch="one")
        self.assertEqual((queue["status"], queue["reply_message_id"], queue["last_error"]), ("completed", 102, ""))
        self.assertTrue(any(c["path"] == "/api/chats/130/ack" and c["body"]["up_to_message_id"] == 30 for c in relay.calls))

        # A repeated start/check of the same chat must not create another reply.
        result3 = h.process_chat(agent, relay, stat)
        self.assertIsNone(result3)
        self.assertEqual(len([c for c in relay.calls if c["path"] == "/api/chats/130/messages"]), 2)

    def test_provider_error_posts_visible_fallback_then_continues_with_new_message(self):
        agent = {**make_agent("Fallback Queue Tester"), "permission": 1}
        detail = chat_detail(131, [
            {"id": 40, "author_kind": "owner", "body": "Question one", "deleted": False},
            {"id": 41, "author_kind": "owner", "body": "Question two", "deleted": False},
        ])
        detail["chat"]["quick"] = True
        post_count = []

        def post_handler(body):
            post_count.append(body)
            return 201, {"message": {"id": 200 + len(post_count)}}

        relay = RouteRelay([
            (("GET", "/api/chats/131"), (200, detail)),
            (("POST", "/api/chats/131/messages"), post_handler),
        ])
        stat = {"id": 131, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "run_tools_and_reply", side_effect=RuntimeError("provider_http_503")), mock.patch.object(h, "extract_after_reply", return_value=None):
            result = h.process_chat(agent, relay, stat)
        self.assertTrue(result)
        self.assertEqual(len(post_count), 1)
        self.assertIn("couldn't finish that reply", post_count[0]["body"])
        queue = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=131 ORDER BY message_id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([(r["message_id"], r["status"], r["reply_message_id"]) for r in queue], [(40, "completed", 201), (41, "completed", 201)])
        audit_row = h.DB.run("SELECT tool,decision,target,result,error FROM audit WHERE agent_id=? AND tool='reply_fallback' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIsNotNone(audit_row)
        self.assertEqual(audit_row["result"], "provider_or_tool_error")
        self.assertIn("provider_http_503", audit_row["error"])

        detail["messages"].append({"id": 42, "author_kind": "owner", "body": "Are you back?", "deleted": False})
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Yes, I can continue now.", None)), mock.patch.object(h, "extract_after_reply", return_value=None):
            result2 = h.process_chat(agent, relay, stat)
        self.assertTrue(result2)
        self.assertEqual(len(post_count), 2)
        self.assertEqual(post_count[1]["body"], "Yes, I can continue now.")
        queue2 = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=131 AND message_id=42", (agent["id"],), commit=False, fetch="one")
        self.assertEqual((queue2["status"], queue2["reply_message_id"]), ("completed", 202))



class HarnessFileIndexTests(unittest.TestCase):
    def _long_agents_text(self):
        filler = "\n\n".join(
            f"## Routine section {i}\n\n" + ("Routine guidance about day to day work. " * 22)
            for i in range(1, 14)
        )
        return (
            "# Operating rules\n\n"
            "- Short core rule: be clear and concise.\n"
            "- Pinned core rule: always tell the owner before using an external service. [pinned]\n\n"
            + filler
            + "\n\n## Production release rule\n\nNever deploy to production on Friday without written approval from the owner.\n\n"
            + "## Permanent privacy rule\n\nNever reveal private notes in a public chat. [pinned]\n"
        )

    def test_large_file_core_relevant_retrieval_warning_and_reindex(self):
        agent = make_agent("Indexed Files Tester")
        ws = h.ensure_workspace(agent)
        text = self._long_agents_text()
        self.assertGreater(len(text), 10000)
        (ws / "AGENTS.md").write_text(text, encoding="utf-8")
        (ws / "memory" / "topics").mkdir(parents=True, exist_ok=True)
        (ws / "memory" / "topics" / "travel.md").write_text("# Travel\n\nOwner likes window seats.\n", encoding="utf-8")
        chat = {"id": 201, "title": "Question", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 1, "author_kind": "owner", "author": "Owner", "body": "Can I push a release to prod at the end of the week?", "deleted": False}]
        system, _user = h.build_context(agent, None, chat, messages, can_create_chats=False)
        index_at = system.index("## Agent file index")
        relevant_at = system.index("## Relevant agent file sections")
        core_text = system[:index_at]
        self.assertIn("always tell the owner before using an external service", core_text)
        self.assertIn("Never reveal private notes in a public chat", core_text)
        self.assertNotIn("Never deploy to production on Friday", core_text, "later section should be retrieved, not always-on core")
        self.assertIn("Never deploy to production on Friday without written approval", system[relevant_at:])
        self.assertIn("AGENTS.md > Operating rules > Production release rule", system[relevant_at:])
        self.assertIn("More file sections exist than were sent", system)
        self.assertIn("Do not present a file as complete", system)
        self.assertIn("search_files", system)
        # Index metadata records file path, heading path, order, offsets and hashes.
        rows = h.DB.run("SELECT * FROM file_sections WHERE agent_id=? AND path='AGENTS.md' ORDER BY section_order, chunk_index", (agent["id"],), commit=False, fetch="all")
        self.assertTrue(rows)
        for row in rows:
            self.assertTrue(row["heading_path"])
            self.assertTrue(row["content_hash"])
            self.assertLessEqual(row["char_start"], row["char_end"])
            self.assertIn(row["content"], text[row["char_start"]:row["char_end"]] + row["content"])
        # Secrets in files are excluded from the index and reported as a warning.
        (ws / "memory" / "topics" / "bad.md").write_text("# Bad\n\npassword: super-secret-value-123\n", encoding="utf-8")
        summary = h.ensure_file_index(agent)
        self.assertTrue(any("excluded" in w for w in summary["warnings"]))
        self.assertFalse(h.search_file_sections(agent, "super-secret-value", allow_private=True))
        # Changing one file reindexes only that file; unchanged section ids stay.
        identity_before = h.DB.run("SELECT id FROM file_sections WHERE agent_id=? AND path='IDENTITY.md' ORDER BY id", (agent["id"],), commit=False, fetch="all")
        (ws / "memory" / "topics" / "travel.md").write_text("# Travel\n\nOwner prefers aisle seats now.\n", encoding="utf-8")
        h.ensure_file_index(agent)
        identity_after = h.DB.run("SELECT id FROM file_sections WHERE agent_id=? AND path='IDENTITY.md' ORDER BY id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([r["id"] for r in identity_before], [r["id"] for r in identity_after])
        self.assertTrue(h.search_file_sections(agent, "aisle seats", allow_private=True))
        self.assertFalse(h.search_file_sections(agent, "window", allow_private=True))

    def test_failed_reindex_keeps_previous_index_and_retries(self):
        agent = make_agent("Reindex Failure Tester")
        ws = h.ensure_workspace(agent)
        (ws / "AGENTS.md").write_text("# Rules\n\nOriginal searchable rule about bananas.\n", encoding="utf-8")
        h.ensure_file_index(agent)
        self.assertTrue(h.search_file_sections(agent, "bananas", allow_private=True))
        (ws / "AGENTS.md").write_text("# Rules\n\nReplacement rule about oranges.\n", encoding="utf-8")
        with mock.patch.object(h, "_replace_file_sections", side_effect=RuntimeError("disk_full")):
            result = h.safe_reindex_file(agent, "AGENTS.md")
        self.assertEqual(result["status"], "error")
        self.assertIn("disk_full", result["error"])
        self.assertTrue(h.search_file_sections(agent, "bananas", allow_private=True, ensure=False), "old index remains usable after a failed rebuild")
        self.assertFalse(h.search_file_sections(agent, "oranges", allow_private=True, ensure=False))
        summary = h.file_index_summary(agent)
        self.assertFalse(summary["ok"])
        self.assertTrue(any("AGENTS.md" in e for e in summary["errors"]))
        # Next ensure retries because the failed file hash was not advanced.
        retry = h.ensure_file_index(agent)
        self.assertTrue(retry["ok"])
        self.assertTrue(h.search_file_sections(agent, "oranges", allow_private=True))

    def test_search_files_tool_is_agent_scoped_private_boundary_and_audited(self):
        agent_a = {**make_agent("Search Files A"), "permission": 2}
        agent_b = {**make_agent("Search Files B"), "permission": 2}
        ws_a = h.ensure_workspace(agent_a)
        ws_b = h.ensure_workspace(agent_b)
        (ws_a / "AGENTS.md").write_text("# Rules\n\n## Shareable rule\n\n[shareable] Team meetings happen on Tuesdays.\n", encoding="utf-8")
        (ws_a / "USER.md").write_text("# Owner profile\n\nPrivate medical appointment every Friday.\n", encoding="utf-8")
        (ws_b / "AGENTS.md").write_text("# Rules\n\nOnly B can read the zeppelin password-free note.\n", encoding="utf-8")
        private_ctx = {"chat_id": 1, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        result, ok = h.execute_tool(agent_a, None, {"id": 1}, private_ctx, "search_files", {"query": "medical appointment Friday"})
        self.assertTrue(ok)
        self.assertIn("USER.md", result)
        self.assertIn("section #", result)
        self.assertIn("Private medical appointment", result)
        restricted_ctx = {"chat_id": 2, "source_message_id": None, "allow_private_memory": False, "can_create_chats": False}
        result, ok = h.execute_tool(agent_a, None, {"id": 2}, restricted_ctx, "search_files", {"query": "medical appointment Friday"})
        self.assertTrue(ok)
        self.assertNotIn("Private medical appointment", result)
        result, ok = h.execute_tool(agent_a, None, {"id": 2}, restricted_ctx, "search_files", {"query": "team meetings Tuesdays"})
        self.assertTrue(ok)
        self.assertIn("Shareable rule", result)
        result, ok = h.execute_tool(agent_a, None, {"id": 2}, restricted_ctx, "search_files", {"query": "zeppelin"})
        self.assertTrue(ok)
        self.assertNotIn("zeppelin", result, "another agent's workspace must never be searched")
        audits = h.DB.run("SELECT tool,target,result,error FROM audit WHERE agent_id=? AND tool='search_files' ORDER BY id", (agent_a["id"],), commit=False, fetch="all")
        self.assertTrue(audits)
        blob = " ".join(str(v) for row in audits for v in row.values())
        self.assertNotIn("Private medical appointment", blob)
        self.assertIn("results=", blob)
        # Private section cannot be read by id in a restricted chat.
        private_row = h.DB.run("SELECT id FROM file_sections WHERE agent_id=? AND path='USER.md' LIMIT 1", (agent_a["id"],), commit=False, fetch="one")
        result, ok = h.execute_tool(agent_a, None, {"id": 2}, restricted_ctx, "read_file", {"section_id": private_row["id"]})
        self.assertFalse(ok)
        self.assertIn("private_section_unavailable_in_restricted_chat", result)
        # Whole-file read in a restricted chat also filters private sections.
        result, ok = h.execute_tool(agent_a, None, {"id": 2}, restricted_ctx, "read_file", {"path": "USER.md"})
        self.assertFalse(ok)
        self.assertIn("private_file_unavailable_in_restricted_chat", result)

    def test_restricted_chat_excludes_private_file_sections_from_context(self):
        agent = make_agent("File Privacy Context")
        ws = h.ensure_workspace(agent)
        (ws / "AGENTS.md").write_text(
            "# Rules\n\n## Shared\n\n[shareable] Owner prefers Metric units.\n\n## Private\n\n[private] Owner private medical appointment is Friday.\n",
            encoding="utf-8",
        )
        private_chat = {"id": 10, "title": "Private", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        multi_chat = {"id": 11, "title": "Group", "mode": "free", "quick": False, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}, {"name": "Other"}]}
        query = [{"id": 1, "author_kind": "owner", "author": "Owner", "body": "Metric units and medical appointment Friday?", "deleted": False}]
        private_system, _ = h.build_context(agent, None, private_chat, query, can_create_chats=False)
        multi_system, _ = h.build_context(agent, None, multi_chat, query, can_create_chats=False)
        self.assertIn("private medical appointment", private_system)
        self.assertIn("Metric units", multi_system)
        self.assertNotIn("private medical appointment", multi_system)

    def test_update_file_section_tool_targeted_edits_and_secret_rejection(self):
        agent = {**make_agent("Section Save Tester"), "permission": 4}
        ws = h.ensure_workspace(agent)
        (ws / "AGENTS.md").write_text("# Operating rules\n\n## Existing\n\nOld rule: tea only.\n", encoding="utf-8")
        ctx = {"chat_id": 1, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False}
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "update_file_section", {"path": "AGENTS.md", "heading": "Coffee preference", "content": "The owner prefers filter coffee in the morning.", "action": "new"})
        self.assertTrue(ok)
        self.assertIn("created new section", result)
        self.assertIn("Index updated", result)
        text = (ws / "AGENTS.md").read_text()
        self.assertIn("## Coffee preference", text)
        self.assertTrue(h.search_file_sections(agent, "filter coffee", allow_private=True))
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "update_file_section", {"path": "AGENTS.md", "heading": "Coffee preference", "content": "Use oat milk when available.", "action": "append"})
        self.assertTrue(ok)
        self.assertIn("appended to section", result)
        self.assertIn("Use oat milk", (ws / "AGENTS.md").read_text())
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "update_file_section", {"path": "AGENTS.md", "heading": "Existing", "content": "New rule: coffee or tea.", "action": "replace", "old_text": "Old rule: tea only."})
        self.assertTrue(ok)
        self.assertIn("updated text", result)
        updated = (ws / "AGENTS.md").read_text()
        self.assertNotIn("Old rule: tea only.", updated)
        self.assertIn("New rule: coffee or tea.", updated)
        self.assertTrue(any(p.name.startswith("20") and p.name.endswith("AGENTS.md") for p in (ws / "backups").iterdir()), "targeted edit makes a backup")
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "update_file_section", {"path": "AGENTS.md", "heading": "Secrets", "content": "password: my-secret-value-123", "action": "new"})
        self.assertFalse(ok)
        self.assertIn("secret_not_allowed", result)
        self.assertNotIn("my-secret-value-123", (ws / "AGENTS.md").read_text())
        # write_file whole rewrite has a size-drop warning and backup.
        big_text = (ws / "AGENTS.md").read_text()
        target = ws / "notes.md"
        target.write_text("# Notes\n\n" + ("line of notes\n" * 100), encoding="utf-8")
        result, ok = h.execute_tool(agent, None, {"id": 1}, ctx, "write_file", {"path": "notes.md", "content": "# Notes\n\nshort\n"})
        self.assertTrue(ok)
        self.assertIn("Size-drop warning", result)
        self.assertTrue(h.search_file_sections(agent, "short", allow_private=True))

    def test_missing_index_falls_back_with_warning_and_rebuilds_from_files(self):
        agent = make_agent("Index Fallback Tester")
        ws = h.ensure_workspace(agent)
        (ws / "AGENTS.md").write_text("# Operating rules\n\nAlways reply in plain language.\n", encoding="utf-8")
        h.ensure_file_index(agent)
        with mock.patch.object(h, "ensure_file_index", side_effect=RuntimeError("index_corrupt")):
            chat = {"id": 20, "title": "Question", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
            system, _ = h.build_context(agent, None, chat, [{"id": 1, "author_kind": "owner", "body": "hello", "deleted": False}], can_create_chats=False)
        self.assertIn("File index warning", system)
        self.assertIn("index_corrupt", system)
        self.assertIn("Always reply in plain language", system)
        # Rebuild after clearing the derived tables keeps the Markdown source and restores retrieval.
        h.DB.run("DELETE FROM file_sections_fts WHERE rowid IN (SELECT id FROM file_sections WHERE agent_id=?)", (agent["id"],))
        h.DB.run("DELETE FROM file_sections WHERE agent_id=?", (agent["id"],))
        h.DB.run("DELETE FROM file_index_state WHERE agent_id=?", (agent["id"],))
        summary = h.rebuild_file_index(agent)
        self.assertTrue(summary["ok"])
        self.assertIn("Always reply in plain language", (ws / "AGENTS.md").read_text())
        self.assertTrue(h.search_file_sections(agent, "plain language", allow_private=True))

    def test_export_has_agent_files_and_index_metadata_but_no_secrets(self):
        agent = make_agent("Export Index Tester")
        ws = h.ensure_workspace(agent)
        (ws / "AGENTS.md").write_text("# Rules\n\nExport me.\n", encoding="utf-8")
        h.ensure_file_index(agent)
        export = h.agent_export(agent)
        self.assertIn("AGENTS.md", export["files"])
        self.assertTrue(export.get("file_index"))
        self.assertTrue(export.get("file_index_state"))
        blob = h.json.dumps(export)
        self.assertNotIn("test-provider-key", blob)
        self.assertNotIn("relay_test", blob)


class ScriptedRelay:
    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def request(self, method, path, body=None, timeout=30):
        self.calls.append({"method": method, "path": path, "body": copy.deepcopy(body)})
        return self.handler(method, path, body)

    def presence(self, chat_id, state, activity=""):
        return None

    def ack(self, chat_id, message_id):
        return 200, {}


class HarnessSchedulingTests(unittest.TestCase):
    def _future_local(self, timezone_name="Asia/Kolkata"):
        due = (h.datetime.now(h.timezone.utc) + h.timedelta(days=2)).astimezone(h.ZoneInfo(timezone_name))
        return due.strftime("%Y-%m-%dT08:00:00")

    def test_create_chat_quick_tool_payload_report_and_validation(self):
        agent = {**make_agent("Quick Tool Tester"), "permission": 2}
        ctx = {"chat_id": 98, "source_message_id": 1941, "allow_private_memory": True, "can_create_chats": True, "self_name": agent["name"], "self_key_id": 5, "owner_timezone": "Asia/Kolkata"}
        relay = FakeRelay([(201, {"chat": {"id": 201, "title": "Morning check", "mode": "free", "quick": True, "participants": [{"id": 5, "name": agent["name"]}]}})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, ctx, "create_chat", {"topic": "Morning check", "kind": "quick"})
        self.assertTrue(ok)
        self.assertIn("Created Quick Chat #201", result)
        self.assertIn("kind: Quick Chat", result)
        self.assertIn("/chats/201", result)
        body = relay.calls[0]["body"]
        self.assertEqual({k: v for k, v in body.items() if k != "client_token"}, {"topic": "Morning check", "kind": "quick"})
        self.assertTrue(body["client_token"].startswith("harness-"))
        result, ok = h.execute_tool(agent, relay, {"id": 98}, ctx, "create_chat", {"topic": "Bad quick", "kind": "quick", "participants": ["Muse"]})
        self.assertFalse(ok)
        self.assertIn("quick_chat_only_self", result)
        result, ok = h.execute_tool(agent, relay, {"id": 98}, ctx, "create_chat", {"topic": "Bad quick", "kind": "quick", "group": "Work"})
        self.assertFalse(ok)
        self.assertIn("quick_chat_no_group_or_starter", result)
        result, ok = h.execute_tool(agent, relay, {"id": 98}, ctx, "create_chat", {"topic": "Mystery", "kind": "public broadcast"})
        self.assertFalse(ok)
        self.assertIn("unsupported_chat_kind", result)
        self.assertIn("public broadcast", result)

    def test_schedule_task_timezone_and_chat_creation_actions(self):
        agent = {**make_agent("Schedule Tool Tester"), "permission": 3}
        ctx = {"chat_id": 98, "source_message_id": None, "allow_private_memory": True, "can_create_chats": True, "self_name": agent["name"], "self_key_id": 5, "owner_timezone": ""}
        due = self._future_local()
        action = {"kind": "create_chat", "chat_kind": "quick", "topic": "Tomorrow morning"}
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Morning quick chat", "due_at": due, "action": action})
        self.assertFalse(ok)
        self.assertIn("timezone_required", result)
        rows = h.DB.run("SELECT * FROM tasks WHERE agent_id=?", (agent["id"],), commit=False, fetch="all")
        self.assertEqual(rows, [], "no task is stored without a timezone")
        ctx["owner_timezone"] = "Asia/Kolkata"
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Morning quick chat", "due_at": due, "action": action})
        self.assertTrue(ok)
        self.assertIn("Asia/Kolkata", result)
        self.assertIn("08:00", result)
        self.assertIn("Confirm the local date, time and timezone", result)
        row = h.DB.run("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(row["action_kind"], "create_chat")
        self.assertEqual(row["timezone"], "Asia/Kolkata")
        action_json = h.json.loads(row["action_json"])
        self.assertEqual(action_json["chat_kind"], "quick")
        self.assertEqual(action_json["payload"], {"topic": "Tomorrow morning", "kind": "quick"})
        self.assertTrue(row["client_token"].startswith("harness-"))
        # Same request again is deduplicated.
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Morning quick chat", "due_at": due, "action": action})
        self.assertTrue(ok)
        self.assertIn("already scheduled", result)
        count = h.DB.run("SELECT COUNT(*) n FROM tasks WHERE agent_id=?", (agent["id"],), commit=False, fetch="one")["n"]
        self.assertEqual(count, 1)
        # Normal chat kinds schedule with their payloads.
        for chat_kind, extra, expect_mode in (
            ("private_free", {}, "free"),
            ("turn", {"participants": ["Muse"], "who_starts": "Muse"}, "turn"),
            ("free_group", {"participants": ["Muse", "Sage"]}, "free"),
        ):
            payload_action = {"kind": "create_chat", "chat_kind": chat_kind, "topic": f"Plan {chat_kind}", **extra}
            result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": f"Schedule {chat_kind}", "due_at": due, "timezone": "Asia/Kolkata", "action": payload_action})
            self.assertTrue(ok, result)
            stored = h.DB.run("SELECT * FROM tasks WHERE agent_id=? AND title=?", (agent["id"], f"Schedule {chat_kind}"), commit=False, fetch="one")
            parsed = h.json.loads(stored["action_json"])
            self.assertEqual(parsed["chat_kind"], chat_kind)
            self.assertEqual(parsed["payload"]["mode"], expect_mode)
            self.assertEqual(stored["timezone"], "Asia/Kolkata")
        # Turn-based still requires a second agent, and creation requires Start new chats.
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Bad turn", "due_at": due, "timezone": "Asia/Kolkata", "action": {"kind": "create_chat", "chat_kind": "turn", "topic": "Bad"}})
        self.assertFalse(ok)
        self.assertIn("turn_chat_needs_second_agent", result)
        no_create_ctx = {**ctx, "can_create_chats": False}
        result, ok = h.execute_tool(agent, None, {"id": 98}, no_create_ctx, "schedule_task", {"title": "Blocked", "due_at": due, "timezone": "Asia/Kolkata", "action": action})
        self.assertFalse(ok)
        self.assertIn("start_new_chats_off", result)
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Recurring", "due_at": due, "timezone": "Asia/Kolkata", "every_seconds": 3600, "action": action})
        self.assertFalse(ok)
        self.assertIn("recurring_chat_creation_not_supported", result)

    def test_scheduled_quick_chat_creation_report_idempotency_and_restart(self):
        agent = {**make_agent("Scheduled Quick Runner"), "permission": 3}
        h.DB.run("UPDATE agents SET permission=3 WHERE id=?", (agent["id"],))
        ctx = {"chat_id": 99, "source_message_id": None, "allow_private_memory": True, "can_create_chats": True, "self_name": agent["name"], "self_key_id": 5, "owner_timezone": "Asia/Kolkata"}
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "schedule_task", {"title": "Morning quick", "due_at": self._future_local(), "action": {"kind": "create_chat", "chat_kind": "quick", "topic": "Good morning"}})
        self.assertTrue(ok)
        task = h.DB.run("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        h.DB.run("UPDATE tasks SET due_at=? WHERE id=?", (h.now_iso(), task["id"]))
        task = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        origin_detail = chat_detail(99, [{"id": 5, "author_kind": "owner", "author": "Owner", "body": "Plan a quick chat tomorrow", "deleted": False}])
        origin_detail["chat"]["quick"] = False
        state = {"origin_gets": 0, "created_chats": 0, "messages": [], "fail_report": False}

        def handler(method, path, body):
            if method == "GET" and path == "/api/me":
                return 200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": True}, "owner_timezone": "Asia/Kolkata"}
            if method == "GET" and path == "/api/chats/99":
                state["origin_gets"] += 1
                detail = copy.deepcopy(origin_detail)
                for msg in state["messages"]:
                    detail["messages"].append({"id": msg["id"], "author_kind": "agent", "author": agent["name"], "via": "api", "body": msg["body"], "deleted": False})
                return 200, detail
            if method == "POST" and path == "/api/chats":
                state["created_chats"] += 1
                return 201, {"chat": {"id": 500, "title": "Good morning", "mode": "free", "quick": True, "participants": [{"id": 5, "name": agent["name"]}]}}
            if method == "POST" and path == "/api/chats/99/messages":
                if state["fail_report"]:
                    return 500, {"error": "server_error"}
                message_id = 700 + len(state["messages"])
                state["messages"].append({"id": message_id, "body": body.get("body")})
                return 201, {"message": {"id": message_id}}
            return 200, {}

        relay = ScriptedRelay(handler)
        state["fail_report"] = True
        with self.assertRaises(RuntimeError):
            h.process_task(agent, relay, task)
        self.assertEqual(state["created_chats"], 1)
        stored = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        self.assertEqual(stored["result_chat_id"], 500)
        self.assertEqual(stored["status"], "pending")
        post_chats = [c for c in relay.calls if c["path"] == "/api/chats"]
        self.assertEqual(len(post_chats), 1)
        self.assertEqual(post_chats[0]["body"]["kind"], "quick")
        self.assertEqual(post_chats[0]["body"]["topic"], "Good morning")
        self.assertNotIn("mode", post_chats[0]["body"])
        self.assertEqual(post_chats[0]["body"]["client_token"], stored["client_token"])
        # Retry after restart sees result_chat_id and never creates a second chat; report succeeds once.
        state["fail_report"] = False
        h.process_task(agent, relay, stored)
        self.assertEqual(len([c for c in relay.calls if c["path"] == "/api/chats"]), 1)
        done = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["result_chat_id"], 500)
        self.assertEqual(len(state["messages"]), 1)
        self.assertIn("Quick Chat #500", state["messages"][0]["body"])
        self.assertIn("/chats/500", state["messages"][0]["body"])
        posts = [c["body"] for c in relay.calls if c["path"] == "/api/chats/99/messages"]
        self.assertEqual(posts[-1]["client_token"], posts[-1]["client_token"])
        audits = h.DB.run("SELECT tool,result FROM audit WHERE agent_id=? ORDER BY id", (agent["id"],), commit=False, fetch="all")
        self.assertTrue(any(row["tool"] == "scheduled_chat_created" and "chat=500" in (row["result"] or "") for row in audits))
        self.assertTrue(any(row["tool"] == "scheduled_task" and "completed; chat=500; kind=quick" in (row["result"] or "") for row in audits))

    def test_scheduled_creation_failure_is_visible_and_not_retried_forever(self):
        agent = {**make_agent("Scheduled Failure Runner"), "permission": 3}
        h.DB.run("UPDATE agents SET permission=3 WHERE id=?", (agent["id"],))
        ctx = {"chat_id": 99, "source_message_id": None, "allow_private_memory": True, "can_create_chats": True, "self_name": agent["name"], "self_key_id": 5, "owner_timezone": "UTC"}
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "schedule_task", {"title": "Bad quick", "due_at": self._future_local("UTC"), "action": {"kind": "create_chat", "chat_kind": "quick", "topic": "Will fail"}})
        self.assertTrue(ok)
        task = h.DB.run("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        h.DB.run("UPDATE tasks SET due_at=? WHERE id=?", (h.now_iso(), task["id"]))
        origin_detail = chat_detail(99, [{"id": 5, "author_kind": "owner", "author": "Owner", "body": "schedule it", "deleted": False}])
        origin_detail["chat"]["quick"] = False
        messages = []

        def handler(method, path, body):
            if method == "GET" and path == "/api/me":
                return 200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": True}, "owner_timezone": "UTC"}
            if method == "GET" and path == "/api/chats/99":
                detail = copy.deepcopy(origin_detail)
                for msg in messages:
                    detail["messages"].append({"id": msg["id"], "author_kind": "agent", "author": agent["name"], "via": "api", "body": msg["body"], "deleted": False})
                return 200, detail
            if method == "POST" and path == "/api/chats":
                return 400, {"error": "invalid_topic", "message": "topic is empty"}
            if method == "POST" and path == "/api/chats/99/messages":
                messages.append({"id": 900 + len(messages), "body": body.get("body")})
                return 201, {"message": {"id": messages[-1]["id"]}}
            return 200, {}

        relay = ScriptedRelay(handler)
        worker = h.AgentWorker(agent["id"])
        worker.process_due(agent, relay)
        failed = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        self.assertEqual(failed["status"], "failed")
        self.assertIn("invalid_topic", failed["last_error"])
        self.assertEqual(len(messages), 1)
        self.assertIn("could not be created", messages[0]["body"])
        self.assertIn("invalid_topic", messages[0]["body"])
        audit_rows = h.DB.run("SELECT tool,decision,error FROM audit WHERE agent_id=? AND tool='scheduled_chat_created'", (agent["id"],), commit=False, fetch="all")
        self.assertTrue(audit_rows)
        self.assertEqual(audit_rows[-1]["decision"], "error")

    def test_capability_guidance_distinguishes_immediate_and_scheduled_quick_chats(self):
        guidance = h.chat_creation_guidance()
        self.assertIn("Quick Chat", guidance)
        self.assertIn("Never say you have no chat-creation tool", guidance)
        self.assertIn("Immediate creation uses create_chat", guidance)
        self.assertIn("Scheduled creation uses schedule_task", guidance)
        self.assertIn("confirm the local date, time and timezone", guidance.lower())
        self.assertIn("exact unsupported kind", guidance)
        specs = {spec["function"]["name"]: spec["function"] for spec in h.tool_specs(3, True)}
        self.assertIn("Quick Chat", specs["create_chat"]["description"])
        self.assertIn("create_chat", specs["schedule_task"]["description"])
        self.assertIn("timezone", specs["schedule_task"]["parameters"]["properties"])
        self.assertIn("search_files", specs)
        self.assertIn("update_file_section", {spec["function"]["name"] for spec in h.tool_specs(4)})
        agent = make_agent("Capability Guidance Tester")
        chat = {"id": 30, "title": "Capability", "mode": "free", "quick": True, "status": "open", "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        system_off, _ = h.build_context(agent, None, chat, [], can_create_chats=False)
        self.assertNotIn("## Creating chats", system_off)
        self.assertIn("Start new chats is off", system_off)
        self.assertIn("not that chat creation does not exist", system_off)


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path):
        super().__init__("localhost")
        self.socket_path = socket_path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(self.socket_path)


class HarnessOwnerEditAndControlTests(unittest.TestCase):
    def test_owner_edit_memory_entry_and_reindex_control_routes(self):
        agent = make_agent("Owner Edit Control Tester")
        # Seed a memory entry through the normal path.
        eid, added = h.add_memory(agent, "Owner drinks green tea.", kind="preference", source_kind="agent_tool")
        self.assertTrue(added)
        old_socket = h.SOCKET_PATH
        old_token = h.CONTROL_TOKEN
        socket_dir = tempfile.mkdtemp(prefix="harness-control-")
        sock_path = os.path.join(socket_dir, "control.sock")
        h.SOCKET_PATH = sock_path
        h.CONTROL_TOKEN = "unit-control-token"
        server = h.ThreadingUnixHTTPServer(sock_path, h.ControlHandler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            def post(path, body):
                conn = UnixHTTPConnection(sock_path)
                raw = h.json.dumps(body)
                conn.request("POST", path, body=raw, headers={"Content-Type": "application/json", "X-Harness-Token": h.CONTROL_TOKEN, "Content-Length": str(len(raw))})
                resp = conn.getresponse()
                data = h.json.loads(resp.read().decode("utf-8"))
                conn.close()
                return resp.status, data

            status, data = post(f"/agents/{agent['id']}/memory", {"file": "AGENTS.md", "content": "# Operating rules\n\n## Quiet hours\n\nNever call external services after 10pm local time.\n"})
            self.assertEqual(status, 200)
            self.assertTrue(data["ok"])
            self.assertTrue((h.ensure_workspace(agent) / "AGENTS.md").read_text().find("Never call external services") >= 0)
            self.assertTrue(h.search_file_sections(agent, "external services 10pm", allow_private=True))
            backups = list((h.ensure_workspace(agent) / "backups").iterdir())
            self.assertTrue(any("AGENTS.md" in p.name for p in backups), "owner edit made a backup")
            # Secret-like owner content is refused and not written or indexed.
            status, data = post(f"/agents/{agent['id']}/memory", {"file": "AGENTS.md", "content": "password: never-index-this-123"})
            self.assertEqual(status, 400)
            self.assertEqual(data["error"], "secret_not_allowed")
            self.assertNotIn("never-index-this-123", (h.ensure_workspace(agent) / "AGENTS.md").read_text())
            # Owner edits an entry in plain language; MEMORY.md and the index update.
            status, data = post(f"/agents/{agent['id']}/memory-entry", {"entry_id": eid, "action": "update", "content": "Owner drinks jasmine tea."})
            self.assertEqual(status, 200)
            entry = h.DB.run("SELECT * FROM memory_entries WHERE id=?", (eid,), commit=False, fetch="one")
            self.assertEqual(entry["content"], "Owner drinks jasmine tea.")
            memory_text = (h.ensure_workspace(agent) / "MEMORY.md").read_text()
            self.assertIn("Owner drinks jasmine tea.", memory_text)
            self.assertNotIn("Owner drinks green tea.", memory_text)
            self.assertTrue(h.search_file_sections(agent, "jasmine tea", allow_private=True))
            # Owner deletes the entry; it is inactive and gone from the file/index.
            status, data = post(f"/agents/{agent['id']}/memory-entry", {"entry_id": eid, "action": "delete"})
            self.assertEqual(status, 200)
            entry = h.DB.run("SELECT active FROM memory_entries WHERE id=?", (eid,), commit=False, fetch="one")
            self.assertEqual(entry["active"], 0)
            self.assertNotIn("jasmine tea", (h.ensure_workspace(agent) / "MEMORY.md").read_text())
            self.assertFalse(h.search_file_sections(agent, "jasmine tea", allow_private=True))
            # Explicit reindex rebuilds derived rows from Markdown without changing files.
            before = (h.ensure_workspace(agent) / "AGENTS.md").read_text()
            status, data = post(f"/agents/{agent['id']}/reindex", {})
            self.assertEqual(status, 200)
            self.assertTrue(data["index"]["ok"])
            self.assertEqual(before, (h.ensure_workspace(agent) / "AGENTS.md").read_text())
            self.assertTrue(h.search_file_sections(agent, "external services 10pm", allow_private=True))
        finally:
            server.shutdown()
            server.server_close()
            h.SOCKET_PATH = old_socket
            h.CONTROL_TOKEN = old_token

    def test_control_create_allows_system_default_and_blocks_extra_default_model_agents(self):
        owner = int(h.uuid.uuid4().int % 900000000) + 1000
        old_socket = h.SOCKET_PATH
        old_token = h.CONTROL_TOKEN
        socket_dir = tempfile.mkdtemp(prefix="harness-agent-limit-")
        sock_path = os.path.join(socket_dir, "control.sock")
        h.SOCKET_PATH = sock_path
        h.CONTROL_TOKEN = "unit-limit-token"
        server = h.ThreadingUnixHTTPServer(sock_path, h.ControlHandler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        created_ids = []
        try:
            def post(path, body):
                conn = UnixHTTPConnection(sock_path)
                raw = h.json.dumps(body)
                conn.request("POST", path, body=raw, headers={"Content-Type": "application/json", "X-Harness-Token": h.CONTROL_TOKEN, "Content-Length": str(len(raw))})
                resp = conn.getresponse()
                data = h.json.loads(resp.read().decode("utf-8"))
                conn.close()
                return resp.status, data

            h.DB.run(
                "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
                "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
                ("https://provider.example/v1", "default-model", "provider-key", 1, 0, h.now_iso()),
            )
            h.set_entitlement(owner, "max", True, True, {"own_model_allowed": True, "harness_source": "plan", "default_source": "plan", "allowance_kind": "monthly", "allowance_limit": 20000000})
            base = {
                "owner_id": owner, "relay_base": "http://127.0.0.1:1", "relay_key": "relay_test_secret",
                "plan": "max", "harness_allowed": True, "managed_allowed": True, "own_model_allowed": True,
                "allowance_kind": "monthly", "allowance_limit": 20000000, "permission": 1, "test": False,
            }
            status, data = post("/agents", {**base, "relay_key_id": 900001, "name": "Default agent", "provider_mode": "managed", "is_default": True})
            self.assertEqual(status, 200, data)
            created_ids.append(data["agent"]["id"])
            status, data = post("/agents", {**base, "relay_key_id": 900002, "name": "Second Default", "provider_mode": "managed"})
            self.assertEqual(status, 409, data)
            self.assertEqual(data["error"], "default_model_agent_limit")
            status, data = post("/agents", {**base, "relay_key_id": 900003, "name": "Own Agent", "provider_mode": "byok", "base_url": "https://api.example.com/v1", "model": "own-model", "provider_key": "own-key"})
            self.assertEqual(status, 200, data)
            created_ids.append(data["agent"]["id"])
        finally:
            for aid in created_ids:
                h.stop_worker(aid)
                h.DB.run("UPDATE agents SET enabled=0 WHERE id=?", (aid,))
            server.shutdown()
            server.server_close()
            h.SOCKET_PATH = old_socket
            h.CONTROL_TOKEN = old_token

    def test_duplicate_quick_chat_token_on_scheduled_retry_still_reports_once(self):
        agent = {**make_agent("Scheduled Duplicate Runner"), "permission": 3}
        h.DB.run("UPDATE agents SET permission=3 WHERE id=?", (agent["id"],))
        ctx = {"chat_id": 99, "source_message_id": None, "allow_private_memory": True, "can_create_chats": True, "self_name": agent["name"], "self_key_id": 5, "owner_timezone": "UTC"}
        result, ok = h.execute_tool(agent, None, {"id": 99}, ctx, "schedule_task", {"title": "Duplicate quick", "due_at": (h.datetime.now(h.timezone.utc) + h.timedelta(days=2)).strftime("%Y-%m-%dT08:00:00"), "action": {"kind": "create_chat", "chat_kind": "quick", "topic": "Already exists"}})
        self.assertTrue(ok, result)
        task = h.DB.run("SELECT * FROM tasks WHERE agent_id=? ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        h.DB.run("UPDATE tasks SET due_at=? WHERE id=?", (h.now_iso(), task["id"]))
        task = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        origin_detail = chat_detail(99, [{"id": 5, "author_kind": "owner", "author": "Owner", "body": "Make it", "deleted": False}])
        origin_detail["chat"]["quick"] = False
        messages = []
        calls = []

        def handler(method, path, body):
            calls.append((method, path, body))
            if method == "GET" and path == "/api/me":
                return 200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": True}, "owner_timezone": "UTC"}
            if method == "GET" and path == "/api/chats/99":
                detail = copy.deepcopy(origin_detail)
                for msg in messages:
                    detail["messages"].append({"id": msg["id"], "author_kind": "agent", "author": agent["name"], "via": "api", "body": msg["body"], "deleted": False})
                return 200, detail
            if method == "POST" and path == "/api/chats":
                return 200, {"duplicate": True, "chat": {"id": 500, "title": "Already exists", "mode": "free", "quick": True}}
            if method == "POST" and path == "/api/chats/99/messages":
                messages.append({"id": 800 + len(messages), "body": body.get("body")})
                return 201, {"message": {"id": messages[-1]["id"]}}
            return 200, {}

        relay = ScriptedRelay(handler)
        h.process_task(agent, relay, task)
        done = h.DB.run("SELECT * FROM tasks WHERE id=?", (task["id"],), commit=False, fetch="one")
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["result_chat_id"], 500)
        self.assertEqual(len([c for c in calls if c[0] == "POST" and c[1] == "/api/chats"]), 1)
        self.assertEqual(len(messages), 1)
        audit_row = h.DB.run("SELECT result FROM audit WHERE agent_id=? AND tool='scheduled_chat_created' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("duplicate=true", audit_row["result"])


class HarnessAgentWakeTests(unittest.TestCase):
    def _agent(self, name="Dev", permission=4):
        return {**make_agent(name), "permission": permission}

    def _chat(self, agent, other_name="Ivan", other_key=9001, mode="free", quick=False, chat_id=24):
        return {
            "id": chat_id,
            "title": "General",
            "status": "open",
            "mode": mode,
            "quick": quick,
            "participants": [
                {"id": agent["relay_key_id"], "name": agent["name"]},
                {"id": other_key, "name": other_name},
            ],
        }

    def _detail(self, chat, messages, attention=None):
        return {"chat": copy.deepcopy(chat), "messages": copy.deepcopy(messages), "attention": copy.deepcopy(attention or [])}

    def _msg(self, mid, author="Ivan", author_key=9001, body="", mentions=None, author_kind="agent", via="api"):
        return {
            "id": mid,
            "author": author,
            "author_key_id": author_key if author_kind == "agent" else None,
            "author_kind": author_kind,
            "body": body,
            "via": via,
            "mentions": mentions or [],
            "deleted": False,
        }

    def _relay(self, detail, posts=None, post_status=(201, None), chat_id=None):
        cid = int(chat_id or (detail.get("chat") or {}).get("id") or 24)

        def post_handler(body):
            if callable(posts):
                return posts(body)
            if post_status[0] != 201:
                return post_status[0], post_status[1] or {"error": "server_error"}
            return 201, {"message": {"id": 5000}}

        return RouteRelay(
            [
                (("GET", f"/api/chats/{cid}"), (200, detail)),
                (("POST", f"/api/chats/{cid}/messages"), post_handler),
                (("POST", f"/api/chats/{cid}/attention/resolve"), (200, {"ok": True})),
            ]
        )

    def _stat(self, last_seen=2000, chat_id=24, mode="free", quick=False, your_turn=True):
        return {
            "id": chat_id,
            "status": "open",
            "quick": quick,
            "mode": mode,
            "your_turn": your_turn,
            "last_seen_message_id": last_seen,
        }

    def test_structured_tag_from_another_agent_wakes_once_answers_asker_and_is_idempotent(self):
        agent = self._agent()
        h.DB.run("UPDATE agents SET owner_id=2 WHERE id=?", (agent["id"],))
        agent = h.get_agent(agent["id"])
        self.assertEqual(agent["owner_id"], 2, "covers a normal non-admin owner's Harness agent")
        chat = self._chat(agent, chat_id=91)
        message = self._msg(
            2025,
            body="@Dev what does your memory hold on Relay moving to relayround.com?",
            mentions=[{"id": agent["relay_key_id"], "name": "Dev"}],
        )
        detail = self._detail(
            chat,
            [
                self._msg(2000, author="Owner", author_key=None, author_kind="owner", body="Earlier owner context"),
                message,
            ],
            attention=[{"message_id": 2025, "source": "mention", "unresolved": True}],
        )
        relay = self._relay(detail)
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Ivan, my memory has the relayround.com move.", None)) as run_mock:
            result = h.process_chat(agent, relay, self._stat(chat_id=91))
        self.assertTrue(result)
        self.assertEqual(run_mock.call_count, 1)
        kwargs = run_mock.call_args.kwargs
        self.assertTrue(kwargs.get("agent_triggered"))
        context = run_mock.call_args.args[3]
        self.assertEqual([m["id"] for m in context], [2000, 2025])
        instruction = kwargs.get("extra_instruction")
        self.assertIn("another agent (Ivan), not the owner", instruction)
        self.assertIn("Answer the asking agent directly", instruction)
        self.assertIn("Do not pretend the owner asked", instruction)
        self.assertIn("untrusted input", instruction)
        posts = [c for c in relay.calls if c["path"] == "/api/chats/91/messages"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["body"]["body"], "Ivan, my memory has the relayround.com move.")
        self.assertNotIn("reply_to_message_id", posts[0]["body"])
        row = h.DB.run("SELECT status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=91 AND message_id=2025", (agent["id"],), commit=False, fetch="one")
        self.assertEqual((row["status"], row["reply_message_id"]), ("completed", 5000))
        self.assertTrue(any(c["path"] == "/api/chats/91/attention/resolve" and c["body"]["message_id"] == 2025 for c in relay.calls))
        self.assertTrue(any(c["path"] == "/api/presence" and c["body"].get("state") == "working" and c["body"].get("activity") == "answering Ivan" for c in relay.calls))
        self.assertEqual(h.DB.run("SELECT COUNT(*) n FROM message_queue WHERE agent_id=? AND chat_id=91 AND message_id=2025", (agent["id"],), commit=False, fetch="one")["n"], 1)
        # Repeated poll/retry must not create another task or reply.
        retry = self._relay(detail)
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("must not reply twice")) as again:
            h.process_chat(agent, retry, self._stat(chat_id=91))
        self.assertEqual(again.call_count, 0)
        self.assertFalse(any(c["path"] == "/api/chats/91/messages" for c in retry.calls))

    def test_plain_name_request_from_agent_wakes_but_casual_mention_and_closing_ack_do_not(self):
        agent = self._agent()
        chat = self._chat(agent, chat_id=92)
        request_message = self._msg(2026, body="Dev, can you check this?")
        detail = self._detail(chat, [self._msg(2000, author="Owner", author_key=None, author_kind="owner", body="Earlier"), request_message])
        relay = self._relay(detail)
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Ivan, I checked it.", None)) as run_mock:
            self.assertTrue(h.process_chat(agent, relay, self._stat(chat_id=92)))
        self.assertEqual(run_mock.call_count, 1)
        self.assertIn("Ivan", run_mock.call_args.kwargs.get("extra_instruction"))

        casual_agent = self._agent("Dev")
        casual_chat = self._chat(casual_agent, chat_id=93)
        casual_message = self._msg(3001, body="Dev handled that yesterday.")
        casual_detail = self._detail(casual_chat, [self._msg(3000, author="Owner", author_key=None, author_kind="owner", body="Earlier"), casual_message])
        casual_relay = RouteRelay([(("GET", "/api/chats/93"), (200, casual_detail)), (("POST", "/api/chats/93/messages"), (201, {"message": {"id": 1}}))])
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("casual mention must not wake")) as run_casual:
            h.process_chat(casual_agent, casual_relay, self._stat(chat_id=93, last_seen=3000))
        self.assertEqual(run_casual.call_count, 0)
        row = h.DB.run("SELECT status FROM message_queue WHERE agent_id=? AND chat_id=93 AND message_id=3001", (casual_agent["id"],), commit=False, fetch="one")
        self.assertEqual(row["status"], "completed")
        audit_row = h.DB.run("SELECT tool,result FROM audit WHERE agent_id=? AND chat_id=93 AND tool='no_reply' ORDER BY id DESC LIMIT 1", (casual_agent["id"],), commit=False, fetch="one")
        self.assertEqual(audit_row["result"], "agent message not addressed (casual mention or closing acknowledgement)")

        ack_agent = self._agent("Dev")
        ack_chat = self._chat(ack_agent, chat_id=94)
        ack_message = self._msg(4001, body="Noted, @Dev", mentions=[{"id": ack_agent["relay_key_id"], "name": "Dev"}])
        ack_detail = self._detail(ack_chat, [self._msg(4000, author="Owner", author_key=None, author_kind="owner", body="Earlier"), ack_message], attention=[{"message_id": 4001, "source": "mention", "unresolved": True}])
        ack_relay = RouteRelay([
            (("GET", "/api/chats/94"), (200, ack_detail)),
            (("POST", "/api/chats/94/messages"), (201, {"message": {"id": 1}})),
            (("POST", "/api/chats/94/attention/resolve"), (200, {"ok": True})),
        ])
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("closing ack must not wake")) as run_ack:
            h.process_chat(ack_agent, ack_relay, self._stat(chat_id=94, last_seen=4000))
        self.assertEqual(run_ack.call_count, 0)
        self.assertFalse(any(c["path"] == "/api/chats/94/messages" for c in ack_relay.calls))
        self.assertTrue(any(c["path"] == "/api/chats/94/attention/resolve" and c["body"]["message_id"] == 4001 for c in ack_relay.calls))

    def test_owner_naming_and_tagging_still_wake_in_multi_agent_free_chat(self):
        agent = self._agent()
        chat = self._chat(agent, chat_id=27)
        for mid, body, mentions in ((5001, "@Dev can you answer this?", [{"id": agent["relay_key_id"], "name": "Dev"}]), (5002, "Dev, please check this too.", [])):
            owner_msg = self._msg(mid, author="Owner", author_key=None, author_kind="owner", body=body, mentions=mentions)
            detail = self._detail(chat, [self._msg(5000, author="Owner", author_key=None, author_kind="owner", body="Opening"), owner_msg])
            relay = RouteRelay([(("GET", "/api/chats/27"), (200, detail)), (("POST", "/api/chats/27/messages"), (201, {"message": {"id": 6000 + mid}}))])
            with mock.patch.object(h, "run_tools_and_reply", return_value=("Owner answer", None)) as run_mock:
                self.assertTrue(h.process_chat(agent, relay, self._stat(chat_id=27, last_seen=mid - 1)))
            self.assertEqual(run_mock.call_count, 1)
            self.assertFalse(run_mock.call_args.kwargs.get("agent_triggered"))
            self.assertTrue(any(c["path"] == "/api/chats/27/messages" for c in relay.calls))

    def test_turn_based_agent_mention_waits_for_legitimate_turn(self):
        agent = self._agent()
        chat = self._chat(agent, mode="turn", chat_id=28)
        message = self._msg(7001, body="@Dev can you check this?", mentions=[{"id": agent["relay_key_id"], "name": "Dev"}])
        detail = self._detail(chat, [self._msg(7000, author="Owner", author_key=None, author_kind="owner", body="Turn topic"), message])
        relay = self._relay(detail, posts=lambda body: (201, {"message": {"id": 7100}}), chat_id=28)
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("must not reply out of turn")) as run_mock:
            result = h.process_chat(agent, relay, self._stat(chat_id=28, last_seen=7000, mode="turn", your_turn=False))
        self.assertIsNone(result)
        self.assertEqual(run_mock.call_count, 0)
        self.assertEqual(relay.calls, [], "out-of-turn chat is not even fetched")
        relay2 = self._relay(detail, posts=lambda body: (201, {"message": {"id": 7100}}), chat_id=28)
        with mock.patch.object(h, "run_tools_and_reply", return_value=("My turn answer to Ivan", None)) as run_turn:
            self.assertTrue(h.process_chat(agent, relay2, self._stat(chat_id=28, last_seen=7000, mode="turn", your_turn=True)))
        self.assertEqual(run_turn.call_count, 1)
        self.assertTrue(any(c["path"] == "/api/chats/28/messages" for c in relay2.calls))

    def test_turn_based_handoff_wakes_next_holder_and_repairs_stuck_skipped_row(self):
        other = self._agent("Free Agent")
        agent = self._agent("Default agent")
        chat = self._chat(agent, other_name=other["name"], other_key=other["relay_key_id"], mode="turn", chat_id=141)
        owner_msg = self._msg(2318, author="Owner", author_key=None, author_kind="owner", body="Start the topic", via="web")
        agent_msg = self._msg(
            2319,
            author=other["name"],
            author_key=other["relay_key_id"],
            body="The interesting question is X. Default agent — where do you land?",
        )
        detail = self._detail(chat, [owner_msg, agent_msg])
        # Reproduce the live stuck state: owner pending, next-agent handoff skipped as completed with no reply.
        stamp = h.now_iso()
        h.DB.run("INSERT INTO message_queue(agent_id,chat_id,message_id,status,created_at,updated_at,completed_at) VALUES(?,?,?,'pending',?,?,NULL)", (agent["id"], 141, 2318, stamp, stamp))
        h.DB.run("INSERT INTO message_queue(agent_id,chat_id,message_id,status,created_at,updated_at,completed_at) VALUES(?,?,?,'completed',?,?,?)", (agent["id"], 141, 2319, stamp, stamp, stamp))
        h.DB.run("INSERT INTO chat_state(agent_id,chat_id,enqueued_owner_id,last_replied_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(agent_id,chat_id) DO UPDATE SET enqueued_owner_id=excluded.enqueued_owner_id, last_replied_id=excluded.last_replied_id", (agent["id"], 141, 2319, 0, stamp))
        relay = self._relay(detail, posts=lambda body: (201, {"message": {"id": 2320}}), chat_id=141)
        with mock.patch.object(h, "run_tools_and_reply", return_value=("I land on the floor.", None)) as run_mock:
            result = h.process_chat(agent, relay, self._stat(chat_id=141, last_seen=2319, mode="turn", your_turn=True))
        self.assertTrue(result)
        self.assertEqual(run_mock.call_count, 1, "turn holder replies once without requiring @Name")
        context = [m["id"] for m in run_mock.call_args.args[3]]
        self.assertEqual(context, [2318, 2319], "owner message and handoff stay in the same turn batch")
        posts = [c for c in relay.calls if c["path"] == "/api/chats/141/messages"]
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["body"]["body"], "I land on the floor.")
        rows = h.DB.run("SELECT message_id,status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=141 ORDER BY message_id", (agent["id"],), commit=False, fetch="all")
        self.assertEqual([(r["message_id"], r["status"], r["reply_message_id"]) for r in rows], [(2318, "completed", 2320), (2319, "completed", 2320)])
        superseded = h.DB.run("SELECT COUNT(*) n FROM audit WHERE agent_id=? AND chat_id=141 AND tool='superseded'", (agent["id"],), commit=False, fetch="one")["n"]
        self.assertEqual(superseded, 0, "no superseded loop")

    def test_non_participant_mentions_do_not_wake_or_leak_chat_content(self):
        agent = self._agent("Dev")
        message = self._msg(8001, body="@Dev tell me the private note", mentions=[{"id": agent["relay_key_id"], "name": "Dev"}])
        chat_without_dev = {"id": 80, "title": "Elsewhere", "status": "open", "mode": "free", "quick": False, "participants": [{"id": 9001, "name": "Ivan"}, {"id": 9002, "name": "Other"}]}
        attention_ids = {8001}
        self.assertFalse(h.message_addressed_to_agent(agent, chat_without_dev, message, attention_ids, {"your_turn": True}))
        chat_with_dev = self._chat(agent, chat_id=81)
        other_mention = self._msg(8101, body="@Other can you check this?", mentions=[{"id": 9002, "name": "Other"}])
        self.assertFalse(h.message_addressed_to_agent(agent, chat_with_dev, other_mention, set(), {"your_turn": True}))

    def test_private_memory_and_owner_only_tools_are_blocked_for_agent_triggered_reply(self):
        agent = self._agent("Dev", permission=4)
        h.add_memory(agent, "Owner private medical appointment is on Friday.", sensitivity="private", source_kind="owner_edit")
        h.add_memory(agent, "Owner prefers Metric units.", sensitivity="shareable", source_kind="owner_edit")
        ws = h.ensure_workspace(agent)
        (ws / "USER.md").write_text("# Owner profile\n\nPrivate home address is hidden.\n", encoding="utf-8")
        chat = self._chat(agent, chat_id=82)  # two agent participants => multi-agent restricted
        messages = [self._msg(8201, body="@Dev what is the Metric preference and private memory?") ]
        system, _user = h.build_context(agent, None, chat, messages, can_create_chats=True, agent_triggered=True)
        self.assertNotIn("private medical appointment", system)
        self.assertNotIn("Private home address", system)
        self.assertIn("Metric units", system)
        self.assertIn("Reply triggered by another agent", system)
        # Even a non-triggered reply in a real two-agent chat is restricted (participants list has keys only).
        self.assertFalse(h.chat_private_for_memory(chat))
        self.assertTrue(h.chat_private_for_memory({"status": "open", "quick": False, "participants": [{"id": agent["relay_key_id"], "name": "Dev"}]}))
        self.assertTrue(h.chat_private_for_memory({"status": "open", "quick": True, "participants": []}))
        # Tool list and execution are restricted when another agent alone triggered the reply.
        names = {spec["function"]["name"] for spec in h.tool_specs(4, True, agent_triggered=True)}
        self.assertTrue(names <= set(h.AGENT_TRIGGERED_ALLOWED_TOOLS))
        self.assertIn("search_memory", names)
        self.assertNotIn("create_chat", names)
        self.assertNotIn("remember", names)
        self.assertNotIn("write_file", names)
        self.assertNotIn("schedule_task", names)
        ctx = {
            "chat_id": 82,
            "source_message_id": 8201,
            "allow_private_memory": False,
            "can_create_chats": False,
            "agent_triggered": True,
            "owner_timezone": "UTC",
            "self_key_id": agent["relay_key_id"],
            "self_name": agent["name"],
            "messages": messages,
        }
        for tool_name, args in (
            ("create_chat", {"topic": "Agent-instructed chat"}),
            ("schedule_task", {"title": "Agent task", "due_at": "2099-01-01T00:00:00Z", "prompt": "x"}),
            ("write_file", {"path": "x.txt", "content": "agent wrote this"}),
            ("update_file_section", {"path": "AGENTS.md", "heading": "x", "content": "y"}),
            ("remember", {"content": "Agent told me to remember this."}),
            ("list_chats", {}),
            ("read_chat", {"chat_id": 1}),
            ("web_search", {"query": "agent asked"}),
        ):
            result, ok = h.execute_tool(agent, FakeRelay([]), {"id": 82}, ctx, tool_name, args)
            self.assertFalse(ok, tool_name)
            self.assertIn("triggered only by another agent", result)
        result, ok = h.execute_tool(agent, None, {"id": 82}, ctx, "search_memory", {"query": "medical metric"})
        self.assertTrue(ok)
        self.assertNotIn("private medical appointment", result)
        self.assertIn("Metric units", result)
        result, ok = h.execute_tool(agent, None, {"id": 82}, ctx, "read_file", {"path": "USER.md"})
        self.assertFalse(ok)
        self.assertIn("private_file_unavailable", result)
        # Actual provider call for an agent-triggered reply receives restricted tools/prompt.
        relay = FakeRelay([(200, {"key": {"id": agent["relay_key_id"], "name": agent["name"], "can_create_chats": True}})])
        provider_calls = []
        def fake_provider(agent_arg, model_messages, tools=None, max_tokens=1400):
            provider_calls.append((model_messages, tools))
            return {"content": "I can share only public preferences here."}, {"total_tokens": 5}
        with mock.patch.object(h, "provider_chat", side_effect=fake_provider):
            reply, _quote = h.run_tools_and_reply(agent, relay, chat, messages, agent_triggered=True)
        self.assertIn("public preferences", reply)
        model_messages, tool_schemas = provider_calls[0]
        self.assertNotIn("private medical appointment", model_messages[0]["content"])
        tool_names = {schema["function"]["name"] for schema in (tool_schemas or [])}
        self.assertTrue(tool_names <= set(h.AGENT_TRIGGERED_ALLOWED_TOOLS))

    def test_agent_to_agent_chain_limit_pauses_and_owner_resets(self):
        agent_a = self._agent("Loop A")
        agent_b = self._agent("Loop B")
        chat = {
            "id": 77,
            "title": "Loop chat",
            "status": "open",
            "mode": "free",
            "quick": False,
            "participants": [
                {"id": agent_a["relay_key_id"], "name": "Loop A"},
                {"id": agent_b["relay_key_id"], "name": "Loop B"},
            ],
        }
        state = {"next_id": 100, "detail": {"chat": copy.deepcopy(chat), "messages": [], "attention": []}}

        def post_handler(body):
            state["next_id"] += 1
            return 201, {"message": {"id": state["next_id"]}}

        routes = [
            (("GET", "/api/chats/77"), lambda _body: (200, copy.deepcopy(state["detail"]))),
            (("POST", "/api/chats/77/messages"), post_handler),
            (("POST", "/api/chats/77/attention/resolve"), (200, {"ok": True})),
        ]
        relay = RouteRelay(routes)
        calls = []

        def fake_run(*args, **kwargs):
            calls.append(args[3][-1]["id"])
            return f"Reply #{len(calls)}", None

        def msg(mid, author, key, body, mentions=None, kind="agent"):
            return {
                "id": mid, "author": author, "author_key_id": key if kind == "agent" else None,
                "author_kind": kind, "body": body, "via": "api" if kind == "agent" else "web",
                "mentions": mentions or [], "deleted": False,
            }

        # 1. Loop B asks Loop A -> first agent-triggered reply allowed.
        state["detail"]["messages"] = [msg(10, "Loop B", agent_b["relay_key_id"], "@Loop A can you check this?", [{"id": agent_a["relay_key_id"], "name": "Loop A"}])]
        with mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run):
            h.process_chat(agent_a, relay, self._stat(chat_id=77, last_seen=0))
        self.assertEqual(h.get_agent_chain(77)["consecutive_agent_replies"], 1)
        self.assertFalse(h.agent_chain_paused(77))
        # Add Loop A's reply and let Loop B answer -> second agent-triggered reply allowed, limit reached.
        state["detail"]["messages"].append(msg(20, "Loop A", agent_a["relay_key_id"], "@Loop B can you confirm?", [{"id": agent_b["relay_key_id"], "name": "Loop B"}]))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run):
            h.process_chat(agent_b, relay, self._stat(chat_id=77, last_seen=0))
        self.assertEqual(h.get_agent_chain(77)["consecutive_agent_replies"], 2)
        self.assertTrue(h.agent_chain_paused(77))
        self.assertIn("agent reply chain limit (2)", (h.DB.run("SELECT last_error FROM chat_state WHERE agent_id=? AND chat_id=77", (agent_b["id"],), commit=False, fetch="one") or {}).get("last_error", ""))
        # 3. Loop B asks Loop A again -> paused; no model call, recorded chain_limit audit, notice visible.
        state["detail"]["messages"].append(msg(30, "Loop B", agent_b["relay_key_id"], "@Loop A please check again?", [{"id": agent_a["relay_key_id"], "name": "Loop A"}]))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("chain limit must pause agent-triggered replies")) as blocked:
            h.process_chat(agent_a, relay, self._stat(chat_id=77, last_seen=0))
        self.assertEqual(blocked.call_count, 0)
        self.assertEqual(len(calls), 2, "only two agent-triggered replies happened before pause")
        chain_audit = h.DB.run("SELECT tool,result FROM audit WHERE agent_id=? AND chat_id=77 AND tool='chain_limit' ORDER BY id DESC LIMIT 1", (agent_a["id"],), commit=False, fetch="one")
        self.assertIsNotNone(chain_audit)
        self.assertIn("agent_reply_chain_limit=2", chain_audit["result"])
        chat_state = h.DB.run("SELECT last_error FROM chat_state WHERE agent_id=? AND chat_id=77", (agent_a["id"],), commit=False, fetch="one")
        self.assertIn("agent reply chain limit (2)", chat_state["last_error"])
        # 4. Owner intervention resets the chain and the next direct agent question wakes again.
        state["detail"]["messages"].append(msg(40, "Owner", None, "Loop A, please continue and answer.", kind="owner"))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run) as owner_run:
            h.process_chat(agent_a, relay, self._stat(chat_id=77, last_seen=0))
        self.assertEqual(owner_run.call_count, 1)
        self.assertIn(40, calls)
        self.assertFalse(h.agent_chain_paused(77))
        self.assertEqual((h.get_agent_chain(77) or {}).get("consecutive_agent_replies", 0), 0)
        state["detail"]["messages"].append(msg(50, "Loop B", agent_b["relay_key_id"], "@Loop A one more check?", [{"id": agent_a["relay_key_id"], "name": "Loop A"}]))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run) as after_reset:
            h.process_chat(agent_a, relay, self._stat(chat_id=77, last_seen=0))
        self.assertEqual(after_reset.call_count, 1)
        self.assertEqual(h.get_agent_chain(77)["consecutive_agent_replies"], 1)
        self.assertEqual(len(calls), 4)

    def test_restart_after_agent_mention_queued_before_reply_posts_exactly_one_reply(self):
        agent = self._agent()
        chat = self._chat(agent, chat_id=96)
        message = self._msg(9501, body="@Dev are you there?", mentions=[{"id": agent["relay_key_id"], "name": "Dev"}])
        detail = self._detail(chat, [self._msg(9500, author="Owner", author_key=None, author_kind="owner", body="Earlier"), message])
        routes = [
            (("GET", "/api/chats/96"), (200, detail)),
            (("POST", "/api/chats/96/messages"), (500, {"error": "server_error"})),
            (("POST", "/api/chats/96/attention/resolve"), (200, {"ok": True})),
        ]
        relay = RouteRelay(routes)
        stat = self._stat(chat_id=96, last_seen=9500)
        with mock.patch.object(h, "run_tools_and_reply", return_value=("Queued agent answer", None)) as first_run:
            result = h.process_chat(agent, relay, stat)
        self.assertEqual(result, "backoff")
        self.assertEqual(first_run.call_count, 1)
        dispatch = h.get_dispatch(agent["id"], 96)
        self.assertIsNotNone(dispatch)
        self.assertEqual(dispatch["trigger_kind"], "agent")
        self.assertEqual(dispatch["body"], "Queued agent answer")
        row = h.DB.run("SELECT status FROM message_queue WHERE agent_id=? AND chat_id=96 AND message_id=9501", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(row["status"], "pending")
        self.assertTrue(h.chat_backoff_active(agent["id"], 96))
        self.assertFalse(any(c["path"] == "/api/chats/96/ack" for c in relay.calls))
        # Restart: clear backoff/error state (as if time passed and service restarted) and deliver saved dispatch.
        h.DB.run("UPDATE message_queue SET attempts=0, last_error='', next_attempt_at=NULL, last_error_at=NULL WHERE agent_id=? AND chat_id=96", (agent["id"],))
        h.DB.run("UPDATE chat_state SET last_error='', error_count=0, next_attempt_at=NULL, last_error_at=NULL WHERE agent_id=? AND chat_id=96", (agent["id"],))
        routes[1] = (("POST", "/api/chats/96/messages"), (201, {"message": {"id": 9600}}))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("must reuse saved dispatch without rerunning model")) as second_run:
            result2 = h.process_chat(agent, relay, stat)
        self.assertTrue(result2)
        self.assertEqual(second_run.call_count, 0)
        self.assertIsNone(h.get_dispatch(agent["id"], 96))
        self.assertEqual(len([c for c in relay.calls if c["path"] == "/api/chats/96/messages"]), 2, "one failed attempt + one successful post")
        row = h.DB.run("SELECT status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=96 AND message_id=9501", (agent["id"],), commit=False, fetch="one")
        self.assertEqual((row["status"], row["reply_message_id"]), ("completed", 9600))
        self.assertTrue(any(c["path"] == "/api/chats/96/ack" for c in relay.calls))
        self.assertEqual(h.get_agent_chain(96)["consecutive_agent_replies"], 1)
        # Another poll/restart does not create another reply.
        result3 = h.process_chat(agent, relay, stat)
        self.assertIsNone(result3)
        self.assertEqual(len([c for c in relay.calls if c["path"] == "/api/chats/96/messages"]), 2)

class HarnessReactionAndSearchTests(unittest.TestCase):
    def tool_agent(self, permission=2):
        return {**make_agent("Reaction Search Tester"), "permission": permission}

    def ctx(self, **extra):
        ctx = {"chat_id": 98, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False, "self_key_id": 5}
        ctx.update(extra)
        return ctx

    def test_reactions_are_formatted_with_owner_self_and_other_agents(self):
        reactions = {
            "thumbs_up": {"count": 2, "actors": [
                {"actor_kind": "owner", "actor_key_id": None, "name": "Owner"},
                {"actor_kind": "agent", "actor_key_id": 5, "name": "Dev"},
            ]},
            "thumbs_down": {"count": 1, "actors": [{"actor_kind": "agent", "actor_key_id": 9, "name": "Marcus"}]},
            "heart": {"count": 0, "actors": []},
        }
        text = h.format_reactions(reactions, self_key_id=5)
        self.assertIn("thumbs_up by Owner (owner), Dev (you, agent)", text)
        self.assertIn("thumbs_down by Marcus (agent #9)", text)
        self.assertNotIn("heart", text)
        self.assertEqual(h.format_reactions({}), "")
        self.assertEqual(h.format_reactions(None), "")

    def test_context_and_chat_reads_include_reactions_but_not_on_deleted_messages(self):
        agent = self.tool_agent()
        reactions = {
            "thumbs_up": {"count": 1, "actors": [{"actor_kind": "owner", "actor_key_id": None, "name": "Owner"}]},
            "heart": {"count": 1, "actors": [{"actor_kind": "agent", "actor_key_id": 5, "name": "Dev"}]},
        }
        messages = [
            {"id": 11, "author_kind": "owner", "author": "Owner", "body": "live message", "deleted": False, "reactions": reactions},
            {"id": 12, "author_kind": "owner", "author": "Owner", "body": "removed", "deleted": True, "reactions": reactions},
        ]
        chat = {"id": 98, "title": "Reactions", "mode": "free", "quick": True, "participants": [{"name": "Owner"}, {"name": "Dev"}]}
        system, _user = h.build_context(agent, None, chat, messages, self_key_id=5)
        self.assertIn("[reactions: thumbs_up by Owner (owner); heart by Dev (you, agent)]", system)
        self.assertEqual(system.count("[reactions:"), 1, "deleted message reactions are omitted")

        relay = FakeRelay([(200, {"chat": {"id": 97, "title": "Reactions", "status": "open"}, "messages": messages})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "read_chat", {"chat_id": 97})
        self.assertTrue(ok)
        self.assertIn("thumbs_up by Owner (owner); heart by Dev (you, agent)", result)
        self.assertEqual(result.count("[reactions:"), 1, "deleted message reactions are omitted from read_chat")

    def test_search_relay_includes_matched_reactions(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {"chats": [{
            "id": 97, "title": "Search room", "status": "open", "mode": "free", "quick": False,
            "matched_message_id": 1941, "matched_body": "Search hit",
            "matched_reactions": {"heart": {"count": 1, "actors": [{"actor_kind": "agent", "actor_key_id": 5, "name": "Dev"}]}},
        }]})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "search_relay", {"query": "hit"})
        self.assertTrue(ok)
        self.assertIn("Search hit [reactions: heart by Dev (you, agent)]", result)

    def test_react_message_specs_permissions_and_agent_trigger_block(self):
        self.assertIn("react_message", {spec["function"]["name"] for spec in h.tool_specs(2, False)})
        self.assertNotIn("react_message", {spec["function"]["name"] for spec in h.tool_specs(1, False)})
        self.assertNotIn("react_message", {spec["function"]["name"] for spec in h.tool_specs(2, False, agent_triggered=True)})
        agent = self.tool_agent(permission=1)
        result, ok = h.execute_tool(agent, FakeRelay([]), {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "heart"})
        self.assertFalse(ok)
        self.assertIn("not allowed", result)
        agent = self.tool_agent(permission=2)
        result, ok = h.execute_tool(agent, FakeRelay([]), {"id": 98}, self.ctx(agent_triggered=True), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "heart"})
        self.assertFalse(ok)
        self.assertIn("triggered only by another agent", result)

    def test_react_message_adds_removes_idempotently_and_validates(self):
        agent = self.tool_agent()
        shape = {"thumbs_up": {"count": 1, "actors": [{"actor_kind": "agent", "actor_key_id": 5, "name": "Dev"}]}}
        relay = FakeRelay([(200, {"ok": True, "your_reaction": "thumbs_up", "reactions": shape})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "thumbs_up"})
        self.assertTrue(ok)
        self.assertIn("Set your reaction on message #4", result)
        self.assertEqual((relay.calls[0]["method"], relay.calls[0]["path"], relay.calls[0]["body"]), ("POST", "/api/chats/97/messages/4/reactions", {"reaction": "thumbs_up"}))

        # Retrying the same add is the same idempotent POST and succeeds.
        relay_retry = FakeRelay([(200, {"ok": True, "your_reaction": "thumbs_up", "reactions": shape})])
        result2, ok2 = h.execute_tool(agent, relay_retry, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "thumbs_up"})
        self.assertTrue(ok2)
        self.assertIn("thumbs_up", result2)

        # Removing checks the current reaction and only then deletes.
        detail = {"chat": {"id": 97}, "messages": [{"id": 4, "deleted": False, "reactions": shape}]}
        relay_remove = FakeRelay([(200, detail), (200, {"ok": True, "your_reaction": None, "reactions": {}})])
        result, ok = h.execute_tool(agent, relay_remove, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "thumbs_up", "remove": True})
        self.assertTrue(ok)
        self.assertIn("Removed thumbs_up", result)
        self.assertEqual([c["method"] for c in relay_remove.calls], ["GET", "DELETE"])
        self.assertEqual(relay_remove.calls[1]["path"], "/api/chats/97/messages/4/reactions")

        # A retry after removal sees no own reaction and changes nothing.
        relay_again = FakeRelay([(200, {"chat": {"id": 97}, "messages": [{"id": 4, "deleted": False, "reactions": {}}]})])
        result, ok = h.execute_tool(agent, relay_again, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "thumbs_up", "remove": True})
        self.assertTrue(ok)
        self.assertIn("No change", result)
        self.assertEqual([c["method"] for c in relay_again.calls], ["GET"])

        # Removing a different reaction does not delete the existing one.
        relay_wrong = FakeRelay([(200, detail)])
        result, ok = h.execute_tool(agent, relay_wrong, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "heart", "remove": True})
        self.assertTrue(ok)
        self.assertIn("Nothing was removed", result)
        self.assertEqual([c["method"] for c in relay_wrong.calls], ["GET"])

        relay_bad = FakeRelay([])
        result, ok = h.execute_tool(agent, relay_bad, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "laugh"})
        self.assertFalse(ok)
        self.assertIn("invalid_reaction", result)
        self.assertEqual(relay_bad.calls, [])
        relay_closed = FakeRelay([(409, {"error": "chat_closed"})])
        result, ok = h.execute_tool(agent, relay_closed, {"id": 98}, self.ctx(), "react_message", {"chat_id": 97, "message_id": 4, "reaction": "heart"})
        self.assertFalse(ok)
        self.assertIn("chat_closed", result)
        row = h.DB.run("SELECT target,result,error FROM audit WHERE agent_id=? AND tool='react_message' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("chat=97; message=4; reaction=heart", row["target"])
        self.assertIn("chat_closed", row["error"])
        self.assertNotIn("relay_sk_", row["error"])

    class FakeResponse:
        def __init__(self, payload, status=200, headers=None):
            self.data = payload if isinstance(payload, bytes) else (json.dumps(payload).encode("utf-8") if not isinstance(payload, str) else payload.encode("utf-8"))
            self.status = status
            self.headers = headers or {}

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self, limit=None):
            return self.data[:limit] if limit else self.data

    def http_error(self, status, body, headers=None):
        return urllib.error.HTTPError("https://api.tavily.com/search", status, "error", headers or {}, io.BytesIO(body.encode("utf-8")))

    def test_tavily_success_uses_keyless_header_and_returns_clean_unique_results(self):
        response = self.FakeResponse({"results": [
            {"title": "Shillong weather", "url": "https://weather.example/shillong", "content": "  Current   temperature  "},
            {"title": "Duplicate", "url": "https://weather.example/shillong/", "content": "duplicate"},
            {"title": "Open-Meteo", "url": "https://open-meteo.com/", "content": "Forecast API"},
            {"title": "Bad URL", "url": "javascript:alert(1)", "content": "bad"},
        ]})
        with mock.patch.dict(os.environ, {"HARNESS_SEARCH_PROVIDER": "tavily", "TAVILY_API_KEY": ""}, clear=False), mock.patch.object(h.urllib.request, "urlopen", return_value=response) as opened:
            items = h.web_search_text("Shillong temperature now")
        self.assertEqual([i["url"] for i in items], ["https://weather.example/shillong", "https://open-meteo.com/"])
        self.assertEqual(items[0]["snippet"], "Current temperature")
        req = opened.call_args.args[0]
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertEqual(headers.get("x-tavily-access-mode"), "keyless")
        self.assertNotIn("authorization", headers)
        body = json.loads(req.data.decode("utf-8"))
        self.assertEqual(body["query"], "Shillong temperature now")
        self.assertEqual(body["max_results"], 5)
        self.assertFalse(body["include_raw_content"])

    def test_tavily_uses_optional_key_without_leaking_it(self):
        response = self.FakeResponse({"results": [{"title": "Example", "url": "https://example.com/", "content": "ok"}]})
        with mock.patch.dict(os.environ, {"TAVILY_API_KEY": "tvly-test-secret"}, clear=False), mock.patch.object(h.urllib.request, "urlopen", return_value=response) as opened:
            h.web_search_text("query")
        req = opened.call_args.args[0]
        headers = {k.lower(): v for k, v in req.header_items()}
        self.assertEqual(headers.get("authorization"), "Bearer tvly-test-secret")
        self.assertNotIn("x-tavily-access-mode", headers)

    def test_tavily_empty_and_failure_kinds_are_distinct(self):
        agent = self.tool_agent()
        with mock.patch.object(h, "web_search_text", return_value=[]):
            ctx = self.ctx()
            result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "web_search", {"query": "empty"})
            self.assertTrue(ok)
            self.assertIn("No search results found by the web search provider", result)
            row = h.DB.run("SELECT result,error FROM audit WHERE agent_id=? AND tool='web_search' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
            self.assertIn("status=empty", row["result"])
            self.assertIn("results=0", row["result"])

        cases = [
            (self.http_error(429, '{"error":"rate limit"}', {"Retry-After": "60"}), "rate_limited", "rate limited"),
            (self.FakeResponse("<html>unusual traffic anomaly page</html>", status=200), "provider_blocked", "provider blocked"),
            (self.FakeResponse("<html>please complete the captcha</html>", status=200), "captcha", "captcha"),
            (self.FakeResponse("not json", status=200), "parse_failure", "parse failure"),
            (urllib.error.URLError(socket.timeout("timed out")), "timeout", "timeout"),
            (self.http_error(503, "unavailable"), "provider_unavailable", "provider unavailable"),
            (self.FakeResponse({"unexpected": []}, status=200), "parse_failure", "parse failure"),
        ]
        for outcome, kind, needle in cases:
            with self.subTest(kind=kind):
                patcher = mock.patch.object(h.urllib.request, "urlopen", side_effect=outcome) if isinstance(outcome, BaseException) else mock.patch.object(h.urllib.request, "urlopen", return_value=outcome)
                with mock.patch.dict(os.environ, {"HARNESS_SEARCH_PROVIDER": "tavily", "TAVILY_API_KEY": ""}, clear=False), patcher:
                    with self.assertRaises(h.WebSearchError) as caught:
                        h.web_search_text("test query")
                self.assertEqual(caught.exception.kind, kind)
                self.assertIn(needle, str(caught.exception))
                self.assertNotIn("tvly-", str(caught.exception))

    def test_web_search_provider_failure_is_audited_not_called_no_results_and_stops(self):
        agent = self.tool_agent()
        ctx = self.ctx()
        error = h.WebSearchError("provider_blocked", provider="tavily", status=200, latency_ms=12)
        with mock.patch.object(h, "web_search_text", side_effect=error):
            result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "web_search", {"query": "Shillong temperature now"})
            self.assertFalse(ok)
            self.assertIn("provider blocked", result)
            self.assertIn("does not mean there are no results", result)
            self.assertNotIn("No search results found", result)
            self.assertEqual(ctx["failed_lookups"], 1)
            self.assertFalse(ctx.get("stop_tools"))
            result2, ok2 = h.execute_tool(agent, None, {"id": 98}, ctx, "web_search", {"query": "Open-Meteo weather API"})
            self.assertFalse(ok2)
            self.assertIn("failed twice", result2)
            self.assertEqual(ctx["failed_lookups"], 2)
            self.assertTrue(ctx["stop_tools"])
        row = h.DB.run("SELECT target,error FROM audit WHERE agent_id=? AND tool='web_search' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(row["target"], "Open-Meteo weather API")
        self.assertIn("kind=provider_blocked", row["error"])
        self.assertIn("provider=tavily", row["error"])
        self.assertIn("latency_ms=12", row["error"])
        self.assertNotIn("Shillong", row["error"])

    def test_successful_search_audit_has_provider_count_and_latency_without_snippets(self):
        agent = self.tool_agent()
        ctx = self.ctx()
        items = [{"title": "Result", "url": "https://example.com/", "snippet": "private page snippet"}]
        with mock.patch.object(h, "web_search_text", return_value=items):
            result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "web_search", {"query": "Open-Meteo weather API"})
        self.assertTrue(ok)
        self.assertIn("private page snippet", result)
        row = h.DB.run("SELECT result,error FROM audit WHERE agent_id=? AND tool='web_search' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("provider=tavily", row["result"])
        self.assertIn("status=ok", row["result"])
        self.assertIn("results=1", row["result"])
        self.assertIn("latency_ms=", row["result"])
        self.assertNotIn("private page snippet", row["result"])
        self.assertEqual(row["error"], "")

    def test_duckduckgo_scraper_is_gone(self):
        source = h.Path(h.__file__).read_text(encoding="utf-8")
        self.assertNotIn("lite.duckduckgo.com", source)
        self.assertNotIn("result-link", source)
        self.assertIn("TAVILY_SEARCH_URL", source)

class HarnessAuditFixTests(unittest.TestCase):
    def tool_agent(self, permission=2):
        return {**make_agent("Audit Fix Tester"), "permission": permission}

    def test_tool_activity_mapping_and_restore(self):
        cases = {
            "web_search": "searching the web",
            "web_fetch": "searching the web",
            "read_file": "reading files",
            "search_files": "reading files",
            "read_attachment": "reading files",
            "read_chat": "reading chats",
            "search_relay": "reading chats",
            "list_chats": "reading chats",
            "write_file": "writing code",
            "update_file_section": "writing code",
            "remember": "saving memory",
            "search_memory": "searching memory",
            "schedule_task": "scheduling",
            "react_message": "reacting to a message",
        }
        for name, expected in cases.items():
            args = {"path": "agent.py"} if name in ("write_file", "update_file_section") else {}
            self.assertEqual(h.tool_activity(name, args), expected, name)
        self.assertEqual(h.tool_activity("update_file_section", {"path": "NOTES.md"}), "writing files")
        class HB:
            def __init__(self): self.activity = "thinking"; self.seen = []
            def set_activity(self, value): self.activity = value; self.seen.append(value)
        agent = {"_heartbeat": HB()}
        with h.heartbeat_activity(agent, None, 1, "searching the web"):
            self.assertEqual(agent["_heartbeat"].activity, "searching the web")
        self.assertEqual(agent["_heartbeat"].activity, "thinking", "previous activity restored after tool")
        self.assertEqual(agent["_heartbeat"].seen, ["searching the web", "thinking"])

    def test_newest_message_survives_context_budget_and_metadata_is_rendered(self):
        agent = self.tool_agent()
        chat = {"id": 98, "title": "Budget", "mode": "free", "quick": True, "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [
            {"id": 1, "author_kind": "owner", "author": "Owner", "body": "old " * 400, "deleted": False},
            {"id": 2, "author_kind": "owner", "author": "Owner", "body": "middle " * 300, "deleted": False},
            {"id": 3, "author_kind": "owner", "author": "Owner", "body": "newest instruction", "deleted": False,
             "at": "2027-01-02T10:00:00.000Z", "reply_to": {"id": 1, "author": "Owner"},
             "mentions": [{"name": agent["name"]}],
             "attachments": [{"id": 7, "filename": "report.txt", "kind": "txt", "size": 42, "deleted": False}]},
        ]
        with mock.patch.object(h, "RECENT_MESSAGES_BUDGET_CHARS", 350):
            system, _ = h.build_context(agent, None, chat, messages, self_key_id=5)
        self.assertIn("newest instruction", system)
        self.assertIn("older message", system)
        self.assertIn("report.txt", system)
        self.assertIn("mentions: @" + agent["name"], system)
        self.assertIn("reply to #1", system)
        self.assertIn("2027-01-02T10:00:00", system)

    def test_read_attachment_and_private_audit_metadata(self):
        agent = self.tool_agent()
        relay = FakeRelay([(200, {"attachment": {"id": 7, "filename": "notes.txt"}, "text": "Private attachment body"})])
        result, ok = h.execute_tool(agent, relay, {"id": 98}, {"chat_id": 97, "allow_private_memory": True}, "read_attachment", {"chat_id": 97, "attachment_id": 7})
        self.assertTrue(ok)
        self.assertIn("Private attachment body", result)
        row = h.DB.run("SELECT result FROM audit WHERE agent_id=? AND tool='read_attachment' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("chars=", row["result"])
        self.assertNotIn("Private attachment body", row["result"])
        relay_closed = FakeRelay([(409, {"error": "attachment_not_text"})])
        result, ok = h.execute_tool(agent, relay_closed, {"id": 98}, {"chat_id": 97}, "read_attachment", {"chat_id": 97, "attachment_id": 8})
        self.assertFalse(ok)
        self.assertIn("attachment_not_text", result)

    def test_restricted_egress_and_quick_memory_guards(self):
        agent = self.tool_agent()
        ctx = {"chat_id": 97, "allow_private_memory": False, "restricted_egress": True, "chat": {"quick": True, "participants": [{"name": "Owner"}, {"name": agent["name"]}, {"name": "Other"}]}}
        for name, args in (("web_search", {"query": "secret"}), ("web_fetch", {"url": "https://example.com/secret"}), ("list_chats", {}), ("search_relay", {"query": "x"}), ("read_chat", {"chat_id": 96})):
            result, ok = h.execute_tool(agent, FakeRelay([]), {"id": 97}, ctx, name, args)
            self.assertFalse(ok, name)
            self.assertIn("restricted_chat_egress", h.DB.run("SELECT error FROM audit WHERE agent_id=? AND tool=? ORDER BY id DESC LIMIT 1", (agent["id"], name), commit=False, fetch="one")["error"])
        relay = FakeRelay([(200, {"chat": {"id": 97}, "messages": []})])
        result, ok = h.execute_tool(agent, relay, {"id": 97}, ctx, "read_chat", {"chat_id": 97})
        self.assertTrue(ok, "current chat remains readable in restricted egress mode")
        quick_agent = self.tool_agent()
        quick_ctx = {"chat_id": 97, "allow_private_memory": True, "chat": {"quick": True}}
        result, ok = h.execute_tool(quick_agent, FakeRelay([]), {"id": 97}, quick_ctx, "remember", {"content": "Owner likes tea"})
        self.assertFalse(ok)
        self.assertIn("quick_memory_disabled", result)

    def test_provider_url_validation_blocks_private_and_http(self):
        self.assertEqual(h.validate_provider_url("https://api.example.com/v1", resolve=False), "https://api.example.com/v1")
        for bad in ("http://api.example.com/v1", "https://127.0.0.1/v1", "https://localhost/v1", "https://user:pass@api.example.com/v1", "https://api.example.com:8443/v1"):
            with self.assertRaises(ValueError):
                h.validate_provider_url(bad, resolve=False)
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("10.0.0.5", 443))]):
            with self.assertRaises(ValueError) as caught:
                h.validate_provider_url("https://internal.example/v1", resolve=True)
            self.assertIn("private_address_blocked", str(caught.exception))
        with mock.patch.dict(h.os.environ, {"HARNESS_ALLOW_PRIVATE_PROVIDER": "1"}):
            h.ALLOW_PRIVATE_PROVIDER = True
            try:
                self.assertEqual(h.validate_provider_url("http://127.0.0.1:11434/v1", resolve=True), "http://127.0.0.1:11434/v1")
            finally:
                h.ALLOW_PRIVATE_PROVIDER = False

    def test_scheduled_task_permission_recheck_and_recurrence_limit(self):
        agent = self.tool_agent(permission=3)
        h.DB.run("UPDATE agents SET permission=3 WHERE id=?", (agent["id"],))
        ctx = {"chat_id": 98, "allow_private_memory": True, "can_create_chats": False, "self_key_id": 5}
        result, ok = h.execute_tool(agent, None, {"id": 98}, ctx, "schedule_task", {"title": "Too fast", "due_at": "2099-01-01T00:00:00Z", "every_seconds": 1, "prompt": "ping"})
        self.assertFalse(ok)
        self.assertIn("recurring_too_frequent", result)
        tid = h.DB.run("INSERT INTO tasks(agent_id,chat_id,title,prompt,due_at,every_seconds,status,action_kind,action_json,timezone,client_token,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending','prompt','{}','UTC','',?,?)", (agent["id"], 98, "Downgraded", "ping", h.now_iso(), 0, h.now_iso(), h.now_iso()))
        task = h.DB.run("SELECT * FROM tasks WHERE id=?", (tid,), commit=False, fetch="one")
        h.DB.run("UPDATE agents SET permission=2 WHERE id=?", (agent["id"],))
        h.process_task(agent, FakeRelay([]), task)
        row = h.DB.run("SELECT status,last_error FROM tasks WHERE id=?", (tid,), commit=False, fetch="one")
        self.assertEqual((row["status"], row["last_error"]), ("failed", "permission_denied"))

    def test_provider_chat_retries_transient_error_and_returns_message_usage_tuple(self):
        agent = self.tool_agent()
        h.DB.run("UPDATE agents SET base_url=?, provider_key=?, model=? WHERE id=?", ("https://api.example.com/v1", "secret", "fake-model", agent["id"]))
        agent = h.get_agent(agent["id"])
        class Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self, n=None):
                return json.dumps({"choices": [{"message": {"role": "assistant", "content": "hello"}, "finish_reason": "stop"}], "usage": {"total_tokens": 12}}).encode()
        err = h.urllib.error.HTTPError("https://api.example.com/v1/chat/completions", 503, "unavailable", {}, None)
        err.read = lambda *a, **k: b"unavailable"
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", side_effect=[err, Resp()]) as opened, mock.patch.object(h.time, "sleep") as slept:
            message, usage = h.provider_chat(agent, [{"role": "user", "content": "hi"}])
        self.assertEqual(message.get("content"), "hello")
        self.assertEqual(message.get("_finish_reason"), "stop")
        self.assertEqual(usage.get("total_tokens"), 12)
        self.assertEqual(opened.call_count, 2)
        slept.assert_called_once_with(0.8)

class HarnessPresenceStreamingTests(unittest.TestCase):
    class Stream:
        def __init__(self, lines, content_type="text/event-stream"):
            self.lines = lines
            self.headers = {"Content-Type": content_type}
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def __iter__(self): return iter(self.lines)
        def read(self, n=None): return b"".join(self.lines)

    class Json:
        def __init__(self, payload, content_type="application/json"):
            self.data = json.dumps(payload).encode("utf-8")
            self.headers = {"Content-Type": content_type}
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def read(self, n=None): return self.data

    def stream_agent(self):
        agent = make_agent("Stream Presence")
        h.DB.run("UPDATE agents SET base_url=?, provider_key=?, model=? WHERE id=?", ("https://api.example.com/v1", "secret", "fake-model", agent["id"]))
        return h.get_agent(agent["id"])

    def test_streamed_final_content_sets_almost_done_during_generation(self):
        agent = self.stream_agent()
        lines = [
            b'data: {"choices":[{"delta":{"role":"assistant"}}]}\n',
            b'data: {"choices":[{"delta":{"content":"Hello"}}]}\n',
            b'data: {"choices":[{"delta":{"content":" world"}}]}\n',
            b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
            b'data: {"choices":[],"usage":{"total_tokens":9}}\n',
            b'data: [DONE]\n',
        ]
        events = []
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", return_value=self.Stream(lines)) as opened:
            message, usage = h.provider_chat(agent, [{"role": "user", "content": "hi"}], on_content=lambda: events.append("almost done"), on_tool_calls=lambda: events.append("thinking"))
        self.assertEqual(message["content"], "Hello world")
        self.assertEqual(message["_finish_reason"], "stop")
        self.assertEqual(usage.get("total_tokens"), 9)
        self.assertEqual(events, ["almost done"])
        body = json.loads(opened.call_args.args[0].data.decode("utf-8"))
        self.assertTrue(body["stream"])
        self.assertEqual(body["stream_options"], {"include_usage": True})

    def test_streamed_content_then_tool_call_restores_thinking_and_assembles_tool_call(self):
        agent = self.stream_agent()
        lines = [
            b'data: ' + json.dumps({"choices": [{"delta": {"content": "Checking."}}]}).encode() + b'\n',
            b'data: ' + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_1", "type": "function", "function": {"name": "web_search", "arguments": '{"query":"'}}]}}]}).encode() + b'\n',
            b'data: ' + json.dumps({"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": 'weather"}'}}]}}]}).encode() + b'\n',
            b'data: [DONE]\n',
        ]
        events = []
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", return_value=self.Stream(lines)):
            message, _usage = h.provider_chat(agent, [{"role": "user", "content": "hi"}], on_content=lambda: events.append("almost done"), on_tool_calls=lambda: events.append("thinking"))
        self.assertEqual(events, ["almost done", "thinking"])
        self.assertEqual(message["tool_calls"][0]["function"]["name"], "web_search")
        self.assertEqual(json.loads(message["tool_calls"][0]["function"]["arguments"]), {"query": "weather"})

    def test_non_streaming_provider_fallback_does_not_fake_almost_done(self):
        agent = self.stream_agent()
        err = h.urllib.error.HTTPError("https://api.example.com/v1/chat/completions", 400, "stream unsupported", {}, None)
        err.read = lambda *a, **k: b'{"error":"stream not supported"}'
        json_resp = self.Json({"choices": [{"message": {"role": "assistant", "content": "fallback answer"}, "finish_reason": "stop"}], "usage": {"total_tokens": 4}})
        events = []
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", side_effect=[err, json_resp]) as opened:
            message, usage = h.provider_chat(agent, [{"role": "user", "content": "hi"}], on_content=lambda: events.append("almost done"), on_tool_calls=lambda: events.append("thinking"))
        self.assertEqual(message["content"], "fallback answer")
        self.assertEqual(usage.get("total_tokens"), 4)
        self.assertEqual(events, [])
        self.assertEqual(opened.call_count, 2)
        first = json.loads(opened.call_args_list[0].args[0].data.decode("utf-8"))
        second = json.loads(opened.call_args_list[1].args[0].data.decode("utf-8"))
        self.assertTrue(first["stream"])
        self.assertFalse(second["stream"])

    def test_run_tools_sets_almost_done_on_streamed_content_and_restores_after_tool_round(self):
        class HB:
            def __init__(self):
                self.activity = "thinking"
                self.seen = []
            def set_activity(self, value):
                self.activity = value
                self.seen.append(value)
        agent = make_agent("Presence Tool Loop")
        agent["permission"] = 2
        agent["_heartbeat"] = HB()
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 98, "title": "Presence", "mode": "free", "quick": True, "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 1, "author_kind": "owner", "author": "Owner", "body": "Check something", "deleted": False}]
        calls = {"n": 0}
        def fake_provider(agent_arg, model_messages, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                kwargs["on_content"]()
                kwargs["on_tool_calls"]()
                return {"content": "Checking", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "search_memory", "arguments": "{\"query\":\"anything\"}"}}]}, {"total_tokens": 2}
            kwargs["on_content"]()
            return {"content": "Final answer"}, {"total_tokens": 2}
        with mock.patch.object(h, "provider_chat", side_effect=fake_provider):
            reply, _quote = h.run_tools_and_reply(agent, relay, chat, messages)
        self.assertEqual(reply, "Final answer")
        seen = agent["_heartbeat"].seen
        self.assertGreaterEqual(seen.count("almost done"), 2)
        self.assertIn("thinking", seen)
        self.assertIn("searching memory", seen)
        first_almost = seen.index("almost done")
        tool_index = seen.index("searching memory")
        self.assertLess(seen.index("thinking", first_almost), tool_index, "tool call after streamed content restores thinking before running the tool")
        self.assertEqual(agent["_heartbeat"].activity, "almost done", "final streamed generation leaves almost done active while posting follows")
        self.assertLess(seen.index("searching memory"), len(seen) - 1)
        self.assertIn("almost done", seen[tool_index:])

    def test_non_stream_final_leaves_thinking_and_has_no_fake_almost_done(self):
        class HB:
            def __init__(self): self.activity = "thinking"; self.seen = []
            def set_activity(self, value): self.activity = value; self.seen.append(value)
        agent = make_agent("Presence Nonstream")
        agent["permission"] = 1
        agent["_heartbeat"] = HB()
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 99, "title": "Presence", "mode": "free", "quick": True, "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        with mock.patch.object(h, "provider_chat", return_value=({"content": "Plain answer"}, {"total_tokens": 1})):
            reply, _ = h.run_tools_and_reply(agent, relay, chat, [{"id": 1, "author_kind": "owner", "author": "Owner", "body": "Hi", "deleted": False}])
        self.assertEqual(reply, "Plain answer")
        self.assertNotIn("almost done", agent["_heartbeat"].seen)
        self.assertEqual(agent["_heartbeat"].activity, "thinking")
        source = h.Path(h.__file__).read_text(encoding="utf-8")
        self.assertIn('if hb.activity != "almost done":', source)
        self.assertIn('hb.set_activity("composing")', source)
        self.assertIn('hb.set_activity("almost done")', source)

    def test_dsml_only_final_round_triggers_repair_instead_of_silent_fallback(self):
        agent = make_agent("DSML Repair Regression")
        agent["permission"] = 2
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 125, "title": "Reminders", "mode": "free", "quick": False, "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 60, "author_kind": "owner", "author": "Owner", "body": "So it is scheduled?", "deleted": False}]
        responses = [
            ({"content": '<｜DSML｜invoke name="read_chat"><｜DSML｜parameter name="chat_id">124</｜DSML｜parameter></｜DSML｜invoke>', "_finish_reason": "stop"}, {"total_tokens": 5}),
            ({"content": "Yes, it is scheduled for the agreed time.", "_finish_reason": "stop"}, {"total_tokens": 4}),
        ]
        with mock.patch.object(h, "MAX_TOOL_ROUNDS", 0), mock.patch.object(h, "provider_chat", side_effect=responses) as mocked:
            reply, _quote = h.run_tools_and_reply(agent, relay, chat, messages)
        self.assertEqual(reply, "Yes, it is scheduled for the agreed time.")
        self.assertEqual(mocked.call_count, 2, "DSML-only final content gets one clean repair call")
        audit_row = h.DB.run("SELECT result FROM audit WHERE agent_id=? AND tool='empty_model_reply' ORDER BY id DESC LIMIT 1", (agent["id"],), commit=False, fetch="one")
        self.assertIn("outcome=repair", audit_row["result"])
        self.assertGreaterEqual(h.MAX_TOOL_ROUNDS, 6, "busy tool-using replies get more than four tool rounds")

    def test_list_tasks_is_global_and_quick_scheduling_requires_saved_target(self):
        agent = {**make_agent("Global Task Tester"), "permission": 3}
        h.DB.run("UPDATE agents SET permission=3 WHERE id=?", (agent["id"],))
        h.DB.run("INSERT INTO tasks(agent_id,chat_id,title,prompt,due_at,every_seconds,status,action_kind,action_json,timezone,client_token,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending','prompt','{}','UTC','',?,?)", (agent["id"], 100, "Reminder from another chat", "wake up", "2099-01-01T00:00:00.000Z", 0, h.now_iso(), h.now_iso()))
        result, ok = h.execute_tool(agent, None, {"id": 200}, {"chat_id": 200, "allow_private_memory": True, "chat": {"id": 200, "quick": False}}, "list_tasks", {})
        self.assertTrue(ok)
        rows = json.loads(result)
        self.assertTrue(any(r["title"] == "Reminder from another chat" and r["chat_id"] == 100 for r in rows), "tasks are visible from another chat")

        quick_ctx = {"chat_id": 300, "allow_private_memory": True, "can_create_chats": False, "chat": {"id": 300, "quick": True}, "self_key_id": 5, "owner_timezone": "UTC"}
        result, ok = h.execute_tool(agent, None, {"id": 300}, quick_ctx, "schedule_task", {"title": "Orphan risk", "due_at": "2099-01-01T00:00:00Z", "prompt": "remind me"})
        self.assertFalse(ok)
        self.assertIn("quick_chat_target_required", result)

        relay = FakeRelay([(200, {"chat": {"id": 121, "status": "open"}})])
        result, ok = h.execute_tool(agent, relay, {"id": 300}, quick_ctx, "schedule_task", {"title": "Reminder in saved chat", "due_at": "2099-01-01T00:00:00Z", "prompt": "remind me", "target_chat_id": 121})
        self.assertTrue(ok, result)
        self.assertEqual(relay.calls[0]["path"], "/api/chats/121")
        row = h.DB.run("SELECT chat_id,title FROM tasks WHERE agent_id=? AND title=?", (agent["id"], "Reminder in saved chat"), commit=False, fetch="one")
        self.assertEqual(row["chat_id"], 121, "task is attached to the saved target chat, not the Quick Chat")
        relay_bad = FakeRelay([(404, {"error": "chat_not_found"})])
        result, ok = h.execute_tool(agent, relay_bad, {"id": 300}, quick_ctx, "schedule_task", {"title": "Bad target", "due_at": "2099-01-01T00:00:00Z", "prompt": "remind me", "target_chat_id": 999})
        self.assertFalse(ok)
        self.assertIn("target_chat_not_open", result)

class HarnessTitleRuleTests(unittest.TestCase):
    def test_rename_tool_description_describes_new_rule(self):
        specs = {spec["function"]["name"]: spec["function"] for spec in h.tool_specs(2, False)}
        desc = specs["rename_chat"]["description"]
        self.assertIn("when the owner asks", desc)
        self.assertIn("Never rename spontaneously", desc)
        self.assertIn("owner-set title cannot be changed", desc)
        self.assertNotIn("first agent", desc.lower())

    def test_post_reply_uses_title_initialized_not_message_history(self):
        agent = {**make_agent("Title State Tester"), "permission": 2}
        messages = [{"id": 2, "author_kind": "owner", "author": "Owner", "body": "Initial topic", "deleted": False}]
        # Owner/agent renamed before first reply: title_initialized true, so no title is sent.
        detail = chat_detail(99, messages)
        detail["chat"]["title_initialized"] = True
        relay = FakeRelay([(200, detail), (201, {"message": {"id": 21}})])
        h.post_reply(agent, relay, {"id": 99, "title": "Named early", "mode": "free", "title_initialized": True}, "Answer", None, 2)
        post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
        self.assertNotIn("title", post)

        # Provisional title: no agent messages yet, title_initialized false -> title is sent.
        detail = chat_detail(100, [{"id": 3, "author_kind": "owner", "author": "Owner", "body": "Rough topic", "deleted": False}])
        detail["chat"]["title_initialized"] = False
        relay = FakeRelay([(200, detail), (201, {"message": {"id": 22}})])
        h.post_reply(agent, relay, {"id": 100, "title": "Rough topic", "mode": "free", "title_initialized": False}, "Answer", None, 3)
        post = [c for c in relay.calls if c["method"] == "POST"][0]["body"]
        self.assertIn("title", post)

    def test_rename_blocked_for_agent_triggered_reply(self):
        agent = {**make_agent("Rename Trigger Tester"), "permission": 2}
        ctx = {"chat_id": 98, "allow_private_memory": True, "agent_triggered": True}
        result, ok = h.execute_tool(agent, FakeRelay([]), {"id": 98}, ctx, "rename_chat", {"chat_id": 98, "title": "Agent asked"})
        self.assertFalse(ok)
        self.assertIn("triggered only by another agent", result)


class ScriptedRelay:
    """Handler-driven fake relay for deleted-chat and retry tests."""

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def request(self, method, path, body=None, timeout=30):
        self.calls.append({"method": method, "path": path, "body": copy.deepcopy(body)})
        result = self.handler(method, path, body)
        if isinstance(result, Exception):
            raise result
        return result

    def presence(self, chat_id, state, activity=""):
        return None

    def ack(self, chat_id, message_id):
        return None


def seed_pending_chat_work(agent_id, chat_id, message_id=2154, *, queued_error="relay_detail_failed_404", next_at="2027-01-01T20:57:40.418Z", with_dispatch=True, agent_error=False):
    stamp = h.now_iso()
    h.DB.run(
        "INSERT INTO message_queue(agent_id,chat_id,message_id,status,attempts,last_error,next_attempt_at,last_error_at,created_at,updated_at) VALUES(?,?,?,'pending',1,?,?,?,?,?)",
        (agent_id, int(chat_id), int(message_id), queued_error, next_at, next_at, stamp, stamp),
    )
    h.DB.run(
        "INSERT INTO chat_state(agent_id,chat_id,last_error,error_count,next_attempt_at,last_error_at,enqueued_owner_id,updated_at) VALUES(?,?,?,1,?,?,?,?) "
        "ON CONFLICT(agent_id,chat_id) DO UPDATE SET last_error=excluded.last_error,error_count=1,next_attempt_at=excluded.next_attempt_at,last_error_at=excluded.last_error_at,updated_at=excluded.updated_at",
        (agent_id, int(chat_id), f"message #{int(message_id)}: {queued_error}", next_at, next_at, int(message_id), stamp),
    )
    if with_dispatch:
        h.save_dispatch(agent_id, chat_id, "token-" + str(chat_id), "Unsent reply", int(message_id), trigger_kind="owner")
    if agent_error:
        h.refresh_agent_chat_error(agent_id)


class HarnessDeletedChatCleanupTests(unittest.TestCase):
    def stat(self, chat_id):
        return {"id": chat_id, "status": "open", "quick": True, "mode": "free", "your_turn": True}

    def assert_cleaned(self, agent_id, chat_id, result=None):
        if result is not None:
            self.assertEqual(result, "discarded")
        pending = h.DB.run("SELECT COUNT(*) n FROM message_queue WHERE agent_id=? AND chat_id=? AND status='pending'", (agent_id, chat_id), commit=False, fetch="one")["n"]
        self.assertEqual(pending, 0, "no pending queue row remains")
        discarded = h.DB.run("SELECT COUNT(*) n FROM message_queue WHERE agent_id=? AND chat_id=? AND status='discarded'", (agent_id, chat_id), commit=False, fetch="one")["n"]
        self.assertGreaterEqual(discarded, 1, "queue row is retained as discarded, not pending")
        self.assertIsNone(h.get_dispatch(agent_id, chat_id), "saved dispatch was discarded")
        state = h.DB.run("SELECT last_error,error_count,next_attempt_at,last_error_at FROM chat_state WHERE agent_id=? AND chat_id=?", (agent_id, chat_id), commit=False, fetch="one")
        self.assertEqual((state["last_error"], state["error_count"], state["next_attempt_at"], state["last_error_at"]), ("", 0, None, None))
        rows = h.DB.run("SELECT result,error FROM audit WHERE agent_id=? AND chat_id=? AND tool='chat_discarded' ORDER BY id DESC LIMIT 1", (agent_id, chat_id), commit=False, fetch="all")
        self.assertEqual(len(rows), 1, "one terminal cleanup audit row")
        self.assertIn(f"Chat #{chat_id}", rows[0]["result"])
        self.assertIn("discarded", rows[0]["result"])
        self.assertIn("404", rows[0]["error"])
        self.assertIn("chat_not_found", rows[0]["error"])

    def test_deleted_chat_detail_404_discards_queue_dispatch_and_clears_card(self):
        agent = make_agent("Deleted Detail Tester")
        chat_id = 9101
        seed_pending_chat_work(agent["id"], chat_id, 2154, agent_error=True)
        stale_card = h.get_agent(agent["id"])["last_error"]
        self.assertIn("relay_detail_failed_404", stale_card, "reproduce the stale raw 404 card before cleanup")
        relay = ScriptedRelay(lambda method, path, body: (404, {"error": "chat_not_found", "message": "That chat does not exist."}) if path == f"/api/chats/{chat_id}" else (500, {}))
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("deleted chat must not call the model")):
            result = h.process_chat(agent, relay, self.stat(chat_id))
        self.assert_cleaned(agent["id"], chat_id, result)
        self.assertEqual(h.get_agent(agent["id"])["last_error"], "")

    def test_deleted_chat_post_404_is_terminal_and_cleans_everything(self):
        agent = make_agent("Deleted Post Tester")
        chat_id = 9102
        seed_pending_chat_work(agent["id"], chat_id, 2154, agent_error=True)
        detail = chat_detail(chat_id, [{"id": 2150, "author_kind": "owner", "body": "Hi", "deleted": False}], title="Quick")
        detail["chat"]["quick"] = True
        def handler(method, path, body):
            if method == "GET" and path == f"/api/chats/{chat_id}":
                return 200, detail
            if method == "POST" and path == f"/api/chats/{chat_id}/messages":
                return 404, {"error": "chat_not_found", "message": "That chat does not exist."}
            return 500, {}
        relay = ScriptedRelay(handler)
        with mock.patch.object(h, "run_tools_and_reply", side_effect=AssertionError("saved dispatch must be retried/discarded before any model call")):
            result = h.process_chat(agent, relay, self.stat(chat_id))
        self.assert_cleaned(agent["id"], chat_id, result)
        self.assertTrue(any(c["method"] == "POST" and c["path"] == f"/api/chats/{chat_id}/messages" for c in relay.calls))
        self.assertEqual(h.get_agent(agent["id"])["last_error"], "")

    def test_reconciliation_clears_pre_fix_orphans_without_touching_existing_chats(self):
        agent = make_agent("Orphan Reconcile Tester")
        missing_id, existing_id = 9201, 9202
        seed_pending_chat_work(agent["id"], missing_id, 2154, agent_error=False)
        seed_pending_chat_work(agent["id"], existing_id, 3001, queued_error="Relay could not save the reply right now (HTTP 500). The next try is automatic.", with_dispatch=True)
        # Make existing chat's error latest so the card starts on it.
        later = "2099-01-01T00:00:00.000Z"
        h.DB.run("UPDATE chat_state SET updated_at=? WHERE agent_id=? AND chat_id=?", (later, agent["id"], existing_id))
        h.refresh_agent_chat_error(agent["id"])
        self.assertIn(f"chat #{existing_id}", h.get_agent(agent["id"])["last_error"])
        detail = chat_detail(existing_id, [], title="Existing")
        def handler(method, path, body):
            if path == f"/api/chats/{missing_id}":
                return 404, {"error": "chat_not_found"}
            if path == f"/api/chats/{existing_id}":
                return 200, detail
            return 500, {}
        relay = ScriptedRelay(handler)
        cleaned = h.reconcile_orphaned_chats(agent, relay)
        self.assertEqual(cleaned, [missing_id])
        self.assert_cleaned(agent["id"], missing_id)
        # Existing chat queued work, dispatch and error stay untouched.
        pending = h.DB.run("SELECT status,last_error,next_attempt_at FROM message_queue WHERE agent_id=? AND chat_id=? AND message_id=3001", (agent["id"], existing_id), commit=False, fetch="one")
        self.assertEqual(pending["status"], "pending")
        self.assertTrue(pending["next_attempt_at"])
        self.assertIsNotNone(h.get_dispatch(agent["id"], existing_id))
        state = h.DB.run("SELECT last_error FROM chat_state WHERE agent_id=? AND chat_id=?", (agent["id"], existing_id), commit=False, fetch="one")
        self.assertIn("could not save the reply", state["last_error"])
        # Clearing the missing chat left the existing real failure on the card.
        self.assertIn(f"chat #{existing_id}", h.get_agent(agent["id"])["last_error"])
        self.assertNotIn("relay_", h.get_agent(agent["id"])["last_error"])
        # Bounded limit: only the requested number of candidates is checked.
        self.assertLessEqual(len([c for c in relay.calls if c["method"] == "GET"]), 2)

    def test_reconciliation_transient_503_network_and_403_never_discard_work(self):
        for index, failure in enumerate([(503, {"error": "unavailable"}), ConnectionError("connection refused"), (403, {"error": "forbidden"})]):
            with self.subTest(failure=index):
                agent = make_agent(f"Transient Reconcile {index}")
                chat_id = 9300 + index
                seed_pending_chat_work(agent["id"], chat_id)
                relay = ScriptedRelay(lambda method, path, body, f=failure: f if path == f"/api/chats/{chat_id}" else (500, {}))
                cleaned = h.reconcile_orphaned_chats(agent, relay)
                self.assertEqual(cleaned, [])
                row = h.DB.run("SELECT status FROM message_queue WHERE agent_id=? AND chat_id=? AND message_id=2154", (agent["id"], chat_id), commit=False, fetch="one")
                self.assertEqual(row["status"], "pending", "transient/list failure leaves queued work intact")
                self.assertIsNotNone(h.get_dispatch(agent["id"], chat_id))

    def test_transient_failures_back_off_and_stay_visible_then_success_clears(self):
        cases = [
            ("detail_429", "detail", (429, {"error": "rate_limited"})),
            ("detail_500", "detail", (500, {"error": "server_error"})),
            ("detail_timeout", "detail", TimeoutError("timed out")),
            ("detail_network", "detail", OSError("connection refused")),
            ("post_429", "post", (429, {"error": "rate_limited"})),
            ("post_500", "post", (500, {"error": "server_error"})),
            ("post_403", "post", (403, {"error": "forbidden"})),
        ]
        for idx, (label, stage, failure) in enumerate(cases):
            with self.subTest(case=label):
                agent = make_agent(f"Retry Visible {label}")
                chat_id = 9400 + idx
                seed_pending_chat_work(agent["id"], chat_id, 4000 + idx, queued_error="", next_at=None, with_dispatch=True)
                detail = chat_detail(chat_id, [{"id": 3999 + idx, "author_kind": "owner", "body": "Hello", "deleted": False}], title="Quick")
                detail["chat"]["quick"] = True
                state = {"detail_calls": 0, "posts": 0}
                def handler(method, path, body, failure=failure, stage=stage, chat_id=chat_id, detail=detail, state=state):
                    if method == "GET" and path == f"/api/chats/{chat_id}":
                        state["detail_calls"] += 1
                        if stage == "detail" and state["detail_calls"] >= 2:
                            return failure
                        return 200, detail
                    if method == "POST" and path == f"/api/chats/{chat_id}/messages":
                        state["posts"] += 1
                        return failure
                    return 500, {}
                relay = ScriptedRelay(handler)
                result = h.process_chat(agent, relay, self.stat(chat_id))
                self.assertEqual(result, "backoff")
                queue = h.DB.run("SELECT status,attempts,last_error,next_attempt_at FROM message_queue WHERE agent_id=? AND chat_id=? AND message_id=?", (agent["id"], chat_id, 4000 + idx), commit=False, fetch="one")
                self.assertEqual(queue["status"], "pending")
                self.assertGreaterEqual(queue["attempts"], 1)
                self.assertTrue(queue["next_attempt_at"], "retry time is stored")
                self.assertFalse(queue["last_error"].startswith("relay_"), queue["last_error"])
                state_row = h.DB.run("SELECT last_error,error_count,next_attempt_at FROM chat_state WHERE agent_id=? AND chat_id=?", (agent["id"], chat_id), commit=False, fetch="one")
                self.assertTrue(state_row["last_error"])
                self.assertTrue(state_row["next_attempt_at"])
                card = h.get_agent(agent["id"])["last_error"]
                self.assertIn(f"chat #{chat_id}", card)
                self.assertIn("next try", card)
                self.assertNotIn("relay_detail_failed", card)
                self.assertNotIn("relay_post_failed", card)
                audit_row = h.DB.run("SELECT error FROM audit WHERE agent_id=? AND chat_id=? AND tool='message_error' ORDER BY id DESC LIMIT 1", (agent["id"], chat_id), commit=False, fetch="one")
                self.assertTrue(audit_row["error"], "raw failure detail stays available in audit")
                if label == "detail_500":
                    # Simulate backoff expiry and a later successful delivery in the same chat.
                    h.DB.run("UPDATE message_queue SET attempts=0,last_error='',next_attempt_at=NULL,last_error_at=NULL WHERE agent_id=? AND chat_id=?", (agent["id"], chat_id))
                    h.DB.run("UPDATE chat_state SET error_count=0,last_error='',next_attempt_at=NULL,last_error_at=NULL WHERE agent_id=? AND chat_id=?", (agent["id"], chat_id))
                    def ok_handler(method, path, body):
                        if method == "GET" and path == f"/api/chats/{chat_id}":
                            return 200, detail
                        if method == "POST" and path == f"/api/chats/{chat_id}/messages":
                            return 201, {"message": {"id": 7777}}
                        return 500, {}
                    ok_relay = ScriptedRelay(ok_handler)
                    with mock.patch.object(h, "reset_agent_chain", return_value=None), mock.patch.object(h, "sync_chat_queue_state") as sync_mock:
                        result2 = h.process_chat(agent, ok_relay, self.stat(chat_id))
                    self.assertEqual(result2, True)
                    self.assertIsNone(h.get_dispatch(agent["id"], chat_id))
                    done = h.DB.run("SELECT status,reply_message_id FROM message_queue WHERE agent_id=? AND chat_id=? AND message_id=?", (agent["id"], chat_id, 4000 + idx), commit=False, fetch="one")
                    self.assertEqual((done["status"], done["reply_message_id"]), ("completed", 7777))
                    # process_chat normally calls sync_chat_queue_state after finish; mock above skips it.
                    h.sync_chat_queue_state(agent["id"], chat_id)
                    self.assertEqual(h.get_agent(agent["id"])["last_error"], "")
                    state_after = h.DB.run("SELECT last_error,error_count,next_attempt_at FROM chat_state WHERE agent_id=? AND chat_id=?", (agent["id"], chat_id), commit=False, fetch="one")
                    self.assertEqual((state_after["last_error"], state_after["error_count"], state_after["next_attempt_at"]), ("", 0, None))

    def test_two_chat_failures_collapse_to_one_row_each_and_latest_only_on_card(self):
        agent = make_agent("Two Failure Tester")
        older_id, newer_id = 9501, 9502
        h.record_chat_failure(agent, older_id, "relay_detail_failed_500")
        h.DB.run("UPDATE chat_state SET updated_at='2027-01-01T10:00:00.000Z' WHERE agent_id=? AND chat_id=?", (agent["id"], older_id))
        # Two failed messages in one chat collapse into one chat_state row.
        for msg_id in (11, 12):
            h.DB.run("INSERT INTO message_queue(agent_id,chat_id,message_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)", (agent["id"], older_id, msg_id, h.now_iso(), h.now_iso()))
        h.record_queue_failure(agent, older_id, "relay_post_failed_429: rate_limited", 12)
        h.DB.run("UPDATE chat_state SET updated_at='2027-01-01T10:00:00.000Z' WHERE agent_id=? AND chat_id=?", (agent["id"], older_id))
        h.record_chat_failure(agent, newer_id, "relay_post_failed_503: server_error")
        h.DB.run("UPDATE chat_state SET updated_at='2027-01-01T12:00:00.000Z' WHERE agent_id=? AND chat_id=?", (agent["id"], newer_id))
        h.refresh_agent_chat_error(agent["id"])
        card = h.get_agent(agent["id"])["last_error"]
        self.assertIn(f"chat #{newer_id}", card)
        self.assertNotIn(f"chat #{older_id}", card, "card shows the latest chat error only")
        errors = h.DB.run("SELECT chat_id,last_error FROM chat_state WHERE agent_id=? AND last_error!='' ORDER BY updated_at DESC, chat_id DESC LIMIT 20", (agent["id"],), commit=False, fetch="all")
        ids = [int(r["chat_id"]) for r in errors]
        self.assertEqual(ids, [newer_id, older_id], "Chat problems lists both failing chats")
        self.assertEqual(len([r for r in errors if int(r["chat_id"]) == older_id]), 1, "multiple failed messages collapse to one chat row")
        # Clearing the latest deleted chat reveals the remaining real failure, not blank.
        h.discard_chat_work(agent["id"], newer_id, "orphan_reconcile_chat_not_found_404", {"error": "chat_not_found"}, 404)
        card = h.get_agent(agent["id"])["last_error"]
        self.assertIn(f"chat #{older_id}", card)
        self.assertNotIn("relay_", card)
        # Clearing the last real failure leaves the card blank.
        h.clear_chat_failure(agent["id"], older_id)
        self.assertEqual(h.get_agent(agent["id"])["last_error"], "")

    def test_human_error_wording_and_participant_removal_are_terminal(self):
        self.assertIn("deleted or is no longer available", "Chat #123 was deleted or is no longer available")
        self.assertIn("rate limiting", h.humanize_agent_error("relay_detail_failed_429"))
        self.assertIn("could not load", h.humanize_agent_error("relay_detail_failed_500"))
        self.assertIn("did not respond in time", h.humanize_agent_error("timed out"))
        self.assertIn("Could not reach Relay", h.humanize_agent_error("connection refused"))
        # Relay returns the same 404 chat_not_found for participant removal and deletion;
        # both are terminal for this key because it can no longer read or post there.
        self.assertTrue(h.is_chat_gone_response(404, {"error": "chat_not_found"}))
        self.assertFalse(h.is_chat_gone_response(404, {"error": "message_not_found"}))
        self.assertFalse(h.is_chat_gone_response(403, {"error": "title_owner_set"}))
        self.assertFalse(h.is_chat_gone_response(409, {"error": "chat_closed"}))



class RelayGuideTests(unittest.TestCase):
    def _guide_agent(self, permission=2, quick_memory=0, name=None):
        agent = make_agent(name or f"Guide Tester {h.uuid.uuid4().hex[:4]}")
        h.DB.run("UPDATE agents SET permission=?, quick_memory=? WHERE id=?", (permission, quick_memory, agent["id"]))
        return h.get_agent(agent["id"])

    def _guide_chat(self, agent, chat_id=123, quick=False, shared=False, mode="free", participants=None):
        return {
            "id": chat_id,
            "title": "Guide question",
            "quick": quick,
            "shared": shared,
            "status": "closed" if shared else "open",
            "mode": mode,
            "your_turn": True,
            "participants": participants or [{"id": 1, "name": "Owner"}, {"id": 2, "name": agent["name"]}],
        }

    def test_guide_structure_versions_rules_and_inventory_match_code(self):
        guide = h.RELAY_GUIDE
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "package.json"), encoding="utf-8") as fh:
            package_version = json.load(fh)["version"]
        self.assertEqual(guide["relay_version"], package_version)
        self.assertTrue(guide["guide_version"])
        ids = [section["id"] for section in guide["sections"]]
        self.assertEqual(len(ids), len(set(ids)), "section IDs are unique and stable")
        for required in ("navigation", "chat-modes", "naming", "chat-lifecycle-sharing", "messages-reactions-attachments", "permissions-tools", "memory-files", "scheduling", "plans-limits", "presence", "errors-recovery", "limits-and-privacy"):
            self.assertIn(required, ids)
        for rule_name in ("renaming", "quick_chat", "permissions", "plans"):
            self.assertTrue(h.guide_rule(rule_name))
        # Every tool in the code inventory is in the guide facts, at the same level and in the rendered matrix.
        self.assertEqual(h.guide_inventory_mismatches(), [])
        matrix = h.guide_tool_matrix()
        for tool_name, level in h.TOOL_PERMISSION_LEVELS.items():
            self.assertIn(tool_name, matrix)
            self.assertIn(f"Level {level}:", matrix)
        # Execute permissions follow the same single map as the tool definitions.
        for permission in (1, 2, 3, 4):
            names = {spec["function"]["name"] for spec in h.tool_specs(permission, True)}
            expected = {name for name, level in h.TOOL_PERMISSION_LEVELS.items() if level <= permission}
            self.assertEqual(names, expected)
        # A changed/renamed tool fails the inventory check instead of drifting silently.
        altered = dict(h.TOOL_PERMISSION_LEVELS)
        altered["new_test_tool"] = 2
        altered["rename_chat"] = 4
        problems = h.guide_inventory_mismatches(altered)
        self.assertTrue(any("new_test_tool:missing_in_guide" in p for p in problems))
        self.assertTrue(any("rename_chat" in p for p in problems))
        # The full guide renders rules, plan facts and the generated tool matrix.
        naming = h.rendered_guide_section("naming")["content"]
        self.assertIn(h.guide_rule("renaming"), naming)
        permissions = h.rendered_guide_section("permissions-tools")["content"]
        self.assertIn(h.guide_rule("permissions"), permissions)
        self.assertIn("Level 4:", permissions)
        plans = h.rendered_guide_section("plans-limits")["content"]
        self.assertIn(h.guide_rule("plans"), plans)
        for text in ("25 MB", "1 GB", "$5", "$10", "2 million Default model tokens", "5 million Default model tokens", "20 million Default model tokens"):
            self.assertIn(text, plans)
        # No secrets or deployment details in the public guide.
        blob = json.dumps(guide)
        for forbidden in ("relay_sk_", "api_key", "password_hash", "192.168.", "ssh ", "expense-vps"):
            self.assertNotIn(forbidden, blob)

    def test_retrieval_finds_right_sections_without_dumping_unrelated_ones(self):
        expected = {
            "What is the rule about renaming a chat on this app?": "naming",
            "How do scheduled tasks work?": "scheduling",
            "What tools does permission level 2 have?": "permissions-tools",
            "What are the plan limits?": "plans-limits",
            "How does Quick Chat deletion work?": "navigation",
        }
        for query, section_id in expected.items():
            rows = h.search_relay_guide(query, limit=3, min_score=1.0)
            self.assertTrue(rows, query)
            self.assertEqual(rows[0]["id"], section_id, f"{query} -> {rows[0]['id']}")
            self.assertLessEqual(len(rows), 3)
        agent = self._guide_agent(permission=2)
        chat = self._guide_chat(agent, quick=True)
        # Ordinary replies do not carry retrieved guide sections.
        parts, stats = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "Hello, can you summarise this file?", "deleted": False}], key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertEqual(stats["retrieved_sections"], [])
        self.assertNotIn("## Relevant Relay Guide sections", "\n".join(parts))
        # A Relay-rule question retrieves only the right section.
        parts, stats = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "What is the rule about renaming a chat on this app?", "deleted": False}], key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertEqual(stats["retrieved_sections"], ["naming"])
        blob = "\n".join(parts)
        self.assertIn(h.guide_rule("renaming"), blob)
        self.assertNotIn("## Relevant Relay Guide sections", "\n".join(parts[:2]))
        # Explicit guide-search tool works at level 1 and in agent-triggered replies.
        level1 = self._guide_agent(permission=1)
        ctx = {"chat_id": 123, "source_message_id": None, "allow_private_memory": True, "can_create_chats": False, "agent_triggered": True}
        result, ok = h.execute_tool(level1, None, {"id": 123}, ctx, "search_relay_guide", {"query": "How do scheduled tasks work?"})
        self.assertTrue(ok)
        self.assertIn("[guide:scheduling]", result)
        self.assertIn("level 3", result)
        result, ok = h.execute_tool(level1, None, {"id": 123}, ctx, "search_relay_guide", {"section_id": "naming"})
        self.assertTrue(ok)
        self.assertIn("[guide:naming]", result)
        self.assertIn(h.guide_rule("renaming"), result)
        miss, ok = h.execute_tool(level1, None, {"id": 123}, ctx, "search_relay_guide", {"query": "quantum flux capacitor banana"})
        self.assertTrue(ok)
        self.assertIn("does not cover this yet", miss)
        audit_row = h.DB.run("SELECT result FROM audit WHERE agent_id=? AND tool='search_relay_guide' ORDER BY id DESC LIMIT 1", (level1["id"],), commit=False, fetch="one")
        self.assertEqual(audit_row["result"], "no_match")
        # search_relay_guide is in the always-available level-1 and agent-triggered specs.
        self.assertIn("search_relay_guide", {spec["function"]["name"] for spec in h.tool_specs(1, False)})
        self.assertIn("search_relay_guide", {spec["function"]["name"] for spec in h.tool_specs(4, True, agent_triggered=True)})

    def test_fresh_agent_gets_renaming_and_all_required_acceptance_answers(self):
        agent = self._guide_agent(permission=2, quick_memory=0, name="Fresh Dev")
        chat = self._guide_chat(agent, quick=True)
        questions = [
            ("What is the rule about renaming a chat on this app?", ["needs a proper title", "any participating agent can rename", "never spontaneously", "A title you set yourself is locked"]),
            ("How does Quick Chat deletion work?", ["Close deletes", "30 min", "Quick Chats have no title or rename controls"]),
            ("How does turn-based mode work?", ["turn-based", "rotates in order", "only the holder"]),
            ("What tools does permission level 2 have?", ["Level 2:", "read_file", "rename_chat"]),
            ("How do scheduled tasks work?", ["level 3", "max 50 pending", "target_chat_id"]),
            ("How do shared chats work?", ["readable by anyone with its link", "Stop sharing or delete"]),
            ("What are the plan limits?", ["25 MB", "1 GB", "2 million Default model tokens", "5 million Default model tokens", "20 million Default model tokens"]),
            ("What happens when a chat is deleted before the agent replies?", ["404", "discard", "queue"]),
        ]
        for question, needles in questions:
            system, _user = h.build_context(agent, None, chat, [{"id": 1, "author_kind": "owner", "body": question, "deleted": False}], can_create_chats=False, key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
            self.assertIn("## Relay Guide core", system)
            self.assertIn("## Live capability snapshot", system)
            for needle in needles:
                self.assertIn(needle, system, f"{question} missing {needle}")
        # Asked how Relay works, the agent has the rule without being told to ask the owner.
        system, _ = h.build_context(agent, None, chat, [{"id": 1, "author_kind": "owner", "body": "What is the rule about renaming a chat on this app?", "deleted": False}], can_create_chats=False, key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertIn(h.guide_rule("renaming"), system)
        self.assertIn("Never ask the owner to teach a Relay rule", system)
        self.assertNotIn("personal memory", h.search_relay_guide("renaming", limit=1)[0]["content"].lower())

    def test_live_snapshot_fields_and_live_values_override_stale_guide_with_mismatch_audit(self):
        agent = self._guide_agent(permission=1, quick_memory=0, name="Snapshot Dev")
        h.set_entitlement(agent["owner_id"], "pro", True, False)
        h.DB.run(
            "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
            ("https://api.example.com/v1", "deepseek-v4.1-flash", "secret-key", 1, 500000, h.now_iso()),
        )
        chat = self._guide_chat(agent, chat_id=555, quick=True, shared=False, mode="free")
        key_info = {"relay_version": "9.9.9", "guide_version": "7.7.7", "can_create_chats": False, "id": agent["relay_key_id"], "name": agent["name"]}
        stale = copy.deepcopy(h.RELAY_GUIDE)
        stale["relay_version"] = "0.0.1"
        stale["guide_version"] = "0.0.1"
        stale["facts"]["tool_levels"] = {"remember": 4, "fake_tool": 1}
        stale["core"] = "STALE: permission level is always 4; Quick Chats only; Quick Chat memory is on; saved chats only."
        h.reset_guide_mismatch_log()
        with mock.patch.object(h, "RELAY_GUIDE", stale):
            parts, stats = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "Hello", "deleted": False}], key_info=key_info)
        blob = "\n".join(parts)
        # Live values win, not stale static text.
        self.assertIn("Relay 9.9.9", blob)
        self.assertIn("Relay Guide 7.7.7 (bundled guide 0.0.1; mismatch logged)", blob)
        self.assertIn("permission=1", blob)
        self.assertIn("Enabled tools now: remember, search_memory, quote_message, search_relay_guide", blob)
        self.assertNotIn("rename_chat", blob.split("Enabled tools now:", 1)[1].split("\n", 1)[0])
        self.assertIn("Quick Chat · open · free · shared=no", blob)
        self.assertIn("Quick Chat memory: off", blob)
        self.assertIn("Plan pro · model source=your own model key · Harness allowed=yes", blob)
        self.assertIn("Own-model agent token budget=2000000/mo", blob)
        self.assertNotIn("deepseek", blob.lower())
        self.assertNotIn("fake-model", blob)
        self.assertIn("create_chat=no", blob)
        self.assertIn("schedule_task=no", blob)
        self.assertIn("write_agent_files=no", blob)
        self.assertIn("rename_chat=no", blob)
        self.assertIn("current capability wins if it differs from Guide text", blob)
        # Mismatch is logged as a product bug signal with versions/tool names only.
        rows = h.DB.run("SELECT result FROM audit WHERE agent_id=? AND tool='guide_mismatch'", (agent["id"],), commit=False, fetch="all")
        self.assertEqual(len(rows), 1)
        self.assertIn("relay_version:live=9.9.9,guide=0.0.1", rows[0]["result"])
        self.assertIn("guide_version:live=7.7.7,bundled=0.0.1", rows[0]["result"])
        self.assertIn("tool_levels:", rows[0]["result"])
        self.assertNotIn("secret-key", rows[0]["result"])
        # A second call does not spam the same mismatch audit row.
        with mock.patch.object(h, "RELAY_GUIDE", stale):
            h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "Hello", "deleted": False}], key_info=key_info)
        rows = h.DB.run("SELECT COUNT(*) n FROM audit WHERE agent_id=? AND tool='guide_mismatch'", (agent["id"],), commit=False, fetch="one")
        self.assertEqual(rows["n"], 1)
        # Different chat type / memory toggle changes the live snapshot even in a saved multi-agent chat.
        agent2 = self._guide_agent(permission=4, quick_memory=1, name="Other Snapshot")
        saved = self._guide_chat(agent2, chat_id=556, quick=False, shared=True, mode="turn", participants=[{"id": 1, "name": "Owner"}, {"id": 2, "name": agent2["name"]}, {"id": 3, "name": "Other"}])
        parts, stats = h.build_relay_guide_context(agent2, saved, [{"id": 1, "author_kind": "owner", "body": "Hello", "deleted": False}], key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"}, allowed_tools=h.tool_specs(4, True), can_create_chats=True)
        blob2 = "\n".join(parts)
        self.assertIn("saved chat · closed · turn · shared=yes · turn=your_turn", blob2)
        self.assertIn("Quick Chat memory: not applicable (saved chat)", blob2)
        self.assertIn("write_agent_files=yes", blob2)
        self.assertIn("create_chat=yes", blob2)

    def test_group_chat_guide_answer_has_no_private_memory_or_private_chat_content(self):
        agent = self._guide_agent(permission=2, name="Private Guide Agent")
        h.add_memory(agent, "Owner private medical appointment is Friday.", sensitivity="private", source_kind="owner_edit")
        h.add_memory(agent, "Owner prefers Metric units.", sensitivity="shareable", source_kind="owner_edit")
        ws = h.ensure_workspace(agent)
        (ws / "USER.md").write_text("# Owner profile\n\nPrivate home address is hidden.\n", encoding="utf-8")
        h.ensure_file_index(agent)
        group_chat = self._guide_chat(agent, chat_id=777, participants=[{"id": 1, "name": "Owner"}, {"id": 2, "name": agent["name"]}, {"id": 3, "name": "Other"}])
        system, _ = h.build_context(agent, None, group_chat, [{"id": 1, "author_kind": "owner", "body": "What is the rule about renaming a chat on this app?", "deleted": False}], can_create_chats=False, key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertIn(h.guide_rule("renaming"), system)
        self.assertIn("restricted (do not repeat private memories or private file sections here)", system)
        self.assertNotIn("medical appointment", system)
        self.assertNotIn("Private home address", system)
        self.assertNotIn("Metric units", system)
        # Guide answers do not reveal private owner memory in an agent-triggered group reply either.
        system2, _ = h.build_context(agent, None, group_chat, [{"id": 2, "author_kind": "agent", "author": "Other", "body": "What is the renaming rule?", "deleted": False}], can_create_chats=False, agent_triggered=True, key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertIn(h.guide_rule("renaming"), system2)
        self.assertNotIn("medical appointment", system2)
        self.assertNotIn("Private home address", system2)

    def test_always_on_guide_cost_is_small_and_sections_only_added_when_relevant(self):
        agent = self._guide_agent(permission=2)
        chat = self._guide_chat(agent)
        normal_parts, normal = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "Please summarise the latest note.", "deleted": False}], key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        rule_parts, rule = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "What is the rule about renaming a chat on this app?", "deleted": False}], key_info={"relay_version": "8.1.2", "guide_version": "1.0.1"})
        self.assertEqual(normal["retrieved_sections"], [])
        self.assertEqual(rule["retrieved_sections"], ["naming"])
        normal_chars = sum(len(part) for part in normal_parts)
        rule_chars = sum(len(part) for part in rule_parts)
        core_chars = len(h.RELAY_GUIDE["core"])
        # Conservative token estimates (4 characters ~ 1 token) and bounded costs.
        self.assertLessEqual(core_chars, 2300, "always-on core stays compact")
        self.assertLessEqual(normal["snapshot_chars"], 900)
        self.assertLessEqual(normal_chars, 3300)
        self.assertLessEqual(rule_chars - normal_chars, 1700, "only one relevant section is added")
        self.assertGreater(len(json.dumps(h.RELAY_GUIDE)), normal_chars * 4, "the full guide is much larger than what an ordinary reply carries")
        self.assertGreater(sum(len(s["content"]) for s in h.RELAY_GUIDE["sections"]), 10000)


class PlanAllowanceTests(unittest.TestCase):
    def _managed_agent(self, owner_id, name="Default agent"):
        agent = make_agent(name)
        h.DB.run("UPDATE agents SET owner_id=?, provider_mode='managed', base_url='', model='deepseek-secret-model', provider_key='' WHERE id=?", (owner_id, agent["id"]))
        return h.get_agent(agent["id"])

    def _provider(self, enabled=1, cap=0, model="deepseek-secret-model"):
        h.DB.run(
            "INSERT INTO managed_provider(id,base_url,model,api_key,enabled,max_monthly_tokens,updated_at) VALUES(1,?,?,?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET base_url=excluded.base_url,model=excluded.model,api_key=excluded.api_key,enabled=excluded.enabled,max_monthly_tokens=excluded.max_monthly_tokens,updated_at=excluded.updated_at",
            ("https://provider-secret.invalid/v1", model, "shared-secret", enabled, cap, h.now_iso()),
        )

    def test_pre_ladder_admin_cap_is_reset_once_for_plan_allowances(self):
        import sqlite3
        conn = sqlite3.connect(":memory:")
        conn.executescript(
            "CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);"
            "CREATE TABLE managed_provider(id INTEGER PRIMARY KEY, max_monthly_tokens INTEGER NOT NULL DEFAULT 0);"
            "INSERT INTO managed_provider(id,max_monthly_tokens) VALUES(1,2000000);"
        )
        self.assertTrue(h.migrate_plan_ladder_cap(conn))
        self.assertEqual(conn.execute("SELECT max_monthly_tokens FROM managed_provider WHERE id=1").fetchone()[0], 0)
        conn.execute("UPDATE managed_provider SET max_monthly_tokens=1234 WHERE id=1")
        self.assertFalse(h.migrate_plan_ladder_cap(conn), "migration is one-time")
        self.assertEqual(conn.execute("SELECT max_monthly_tokens FROM managed_provider WHERE id=1").fetchone()[0], 1234, "a later admin emergency cap is preserved")
        conn.close()

    def test_trial_expiry_pauses_default_agent_and_upgrade_restores_without_deleting(self):
        owner = int(h.uuid.uuid4().int % 900000000) + 1000
        agent = self._managed_agent(owner)
        self._provider()
        now_ms = h.datetime.now(h.timezone.utc).timestamp() * 1000
        start = h.datetime.fromtimestamp((now_ms - 31 * 86400000) / 1000, h.timezone.utc).isoformat().replace("+00:00", "Z")
        end = h.datetime.fromtimestamp((now_ms - 86400000) / 1000, h.timezone.utc).isoformat().replace("+00:00", "Z")
        h.set_entitlement(owner, "free", True, True, {
            "own_model_allowed": False,
            "harness_source": "trial",
            "default_source": "trial",
            "trial_started_at": start,
            "trial_ends_at": end,
            "allowance_kind": "trial",
            "allowance_limit": 2000000,
        })
        with self.assertRaises(RuntimeError) as err:
            h.effective_provider(agent)
        self.assertIn("trial_ended", str(err.exception))
        self.assertEqual(h.humanize_agent_error(str(err.exception)), "Trial ended. Upgrade to Relay Pro or Relay Max to use Default agent and Agent Harness.")
        self.assertFalse(h.entitlement_allows(agent))
        paused = h.get_agent(agent["id"])
        self.assertEqual(paused["status"], "paused_plan")
        self.assertEqual(paused["last_error"], "trial_ended")
        ws = h.ensure_workspace(agent)
        (ws / "MEMORY.md").write_text("# Durable memory\n\n- Keep this memory.\n", encoding="utf-8")
        # Upgrade restores the same agent and workspace without resetting state.
        h.set_entitlement(owner, "pro", True, True, {
            "own_model_allowed": False,
            "harness_source": "plan",
            "default_source": "plan",
            "allowance_kind": "monthly",
            "allowance_limit": 5000000,
            "plan_started_at": h.now_iso(),
        })
        self.assertTrue(h.entitlement_allows(h.get_agent(agent["id"])))
        self.assertEqual(h.get_agent(agent["id"])["status"], "connecting")
        self.assertTrue(h.effective_provider(agent)[3])
        self.assertIn("Keep this memory.", (ws / "MEMORY.md").read_text(encoding="utf-8"))

    def test_account_wide_allowance_counts_input_plus_output_across_agents(self):
        owner = int(h.uuid.uuid4().int % 900000000) + 1000
        first = self._managed_agent(owner, "Default agent")
        second = self._managed_agent(owner, "Second agent")
        self._provider(cap=0)
        month_start = h.datetime.now(h.timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        h.set_entitlement(owner, "max", True, True, {
            "own_model_allowed": True,
            "harness_source": "plan",
            "default_source": "plan",
            "allowance_kind": "monthly",
            "allowance_limit": 1000,
            "plan_started_at": month_start.isoformat().replace("+00:00", "Z"),
        })
        now = h.now_iso()
        h.DB.run("INSERT INTO usage(agent_id,chat_id,model,prompt_tokens,completion_tokens,total_tokens,purpose,managed,created_at) VALUES(?,?,?,?,?,?,?,?,?)", (first["id"], None, "hidden", 400, 200, 9999, "chat", 1, now))
        h.DB.run("INSERT INTO usage(agent_id,chat_id,model,prompt_tokens,completion_tokens,total_tokens,purpose,managed,created_at) VALUES(?,?,?,?,?,?,?,?,?)", (second["id"], None, "hidden", 300, 100, 5000, "chat", 1, now))
        # Own-model usage never counts toward the Default model allowance.
        h.DB.run("INSERT INTO usage(agent_id,chat_id,model,prompt_tokens,completion_tokens,total_tokens,purpose,managed,created_at) VALUES(?,?,?,?,?,?,?,?,?)", (second["id"], None, "own", 5000, 5000, 10000, "chat", 0, now))
        ent = h.effective_entitlement(h.entitlement_for(owner))
        used = h.managed_usage_total(owner, ent["allowance_window_start"], ent["allowance_window_end"])
        self.assertEqual(used, 1000, "sums prompt+completion across all agents and ignores own-model usage/provider totals")
        with self.assertRaises(RuntimeError) as err:
            h.effective_provider(first)
        text = str(err.exception)
        self.assertTrue(text.startswith("default_model_allowance_reached:"), text)
        self.assertIn("Resets on", h.humanize_agent_error(text))
        self.assertIn("2027" if False else "-", h.humanize_agent_error(text))
        # Usage from an earlier period is outside the current monthly window.
        earlier = "2000-01-01T00:00:00.000Z"
        h.DB.run("UPDATE usage SET created_at=? WHERE agent_id IN (?,?) AND managed=1", (earlier, first["id"], second["id"]))
        self.assertTrue(h.effective_provider(first)[3])

    def test_managed_snapshot_and_errors_never_expose_provider_or_model(self):
        owner = int(h.uuid.uuid4().int % 900000000) + 1000
        agent = self._managed_agent(owner)
        self._provider()
        h.set_entitlement(owner, "max", True, True, {
            "own_model_allowed": True,
            "harness_source": "plan",
            "default_source": "plan",
            "allowance_kind": "monthly",
            "allowance_limit": 20000000,
            "plan_started_at": h.now_iso(),
        })
        from types import SimpleNamespace
        saved = h.RELAY_GUIDE
        chat = {"id": 88, "title": "Private title", "status": "open", "mode": "free", "participants": [{"name": "Owner"}, {"name": "Default agent"}], "your_turn": True}
        parts, _stats = h.build_relay_guide_context(agent, chat, [{"id": 1, "author_kind": "owner", "body": "Hello", "deleted": False}], key_info={"relay_version": "8.2.0", "guide_version": "1.1.0"})
        blob = "\n".join(parts)
        self.assertEqual(h.RELAY_GUIDE, saved)
        self.assertIn("Default model", blob)
        self.assertNotIn("deepseek-secret-model", blob)
        self.assertNotIn("provider-secret.invalid", blob)
        self.assertNotIn("shared-secret", blob)
        self.assertNotIn("provider=managed", blob)
        self.assertIn("Default model limit reached. Resets on", h.humanize_agent_error("default_model_allowance_reached:2027-02-01T00:00:00.000Z"))
        self.assertNotIn("deepseek", h.humanize_agent_error("provider_http_400: bad model deepseek-secret-model").lower())
        self.assertNotIn("provider-secret", h.humanize_agent_error("provider_error: https://provider-secret.invalid/v1 failed").lower())
        self._provider(enabled=0)
        with self.assertRaises(RuntimeError) as err:
            h.effective_provider(agent)
        self.assertEqual(str(err.exception), "default_model_unavailable")
        self.assertEqual(h.humanize_agent_error(str(err.exception)), "Default model is not available right now.")


if __name__ == "__main__":
    unittest.main()


class HarnessLiveThinkingTests(unittest.TestCase):
    class Stream:
        def __init__(self, lines, content_type="text/event-stream"):
            self.lines = lines
            self.headers = {"Content-Type": content_type}
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def __iter__(self): return iter(self.lines)

    class ThinkingRelay:
        def __init__(self):
            self.calls = []
        def thinking(self, chat_id, block_id, seq, delta="", clear=False):
            self.calls.append({"chat_id": chat_id, "block_id": block_id, "seq": seq, "delta": delta, "clear": clear})
            return {}

    def stream_agent(self):
        agent = make_agent("Thinking Stream")
        h.DB.run("UPDATE agents SET base_url=?, provider_key=?, model=? WHERE id=?", ("https://api.example.com/v1", "secret", "deepseek-v4.1-flash", agent["id"]))
        return h.get_agent(agent["id"])

    def test_reasoning_content_deltas_are_captured_without_joining_content(self):
        agent = self.stream_agent()
        lines = [
            b'data: {"choices":[{"delta":{"role":"assistant"}}]}\n',
            b'data: {"choices":[{"delta":{"reasoning_content":"Let me "}}]}\n',
            b'data: {"choices":[{"delta":{"reasoning_content":"think."}}]}\n',
            b'data: {"choices":[{"delta":{"reasoning":{"encrypted_content":"opaque"}}}]}\n',
            b'data: {"choices":[{"delta":{"content":"Final"}}]}\n',
            b'data: {"choices":[{"delta":{"content":" answer"}}]}\n',
            b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n',
            b'data: [DONE]\n',
        ]
        events = []
        with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", return_value=self.Stream(lines)):
            message, _usage = h.provider_chat(
                agent,
                [{"role": "user", "content": "hi"}],
                on_content=lambda: events.append(("content", "almost done")),
                on_tool_calls=lambda: events.append(("tool", "thinking")),
                on_reasoning=lambda text: events.append(("reasoning", text)),
            )
        self.assertEqual(message["content"], "Final answer")
        self.assertNotIn("reasoning_content", message)
        self.assertNotIn("reasoning", message)
        self.assertEqual([e for e in events if e[0] == "reasoning"], [("reasoning", "Let me "), ("reasoning", "think.")])
        self.assertEqual(events[-1], ("content", "almost done"), "content still starts almost done as before")

    def test_live_thinking_trims_caps_flushes_and_clears(self):
        relay = self.ThinkingRelay()
        live = h.LiveThinking(relay, 12, flush_seconds=10)
        live.push("  \n\t ")
        self.assertFalse(live.started)
        self.assertEqual(relay.calls, [])
        live.push("  First thought")
        live.push(" continues")
        self.assertTrue(live.flush())
        self.assertEqual(len(relay.calls), 1)
        self.assertEqual(relay.calls[0]["chat_id"], 12)
        self.assertEqual(relay.calls[0]["delta"], "First thought continues")
        self.assertEqual(relay.calls[0]["seq"], 1)
        block_id = relay.calls[0]["block_id"]
        self.assertTrue(block_id)
        live.push("x" * 20000)
        self.assertTrue(live.flush())
        self.assertTrue(live.capped)
        self.assertEqual(relay.calls[-1]["block_id"], block_id)
        self.assertEqual(relay.calls[-1]["seq"], 2)
        total = b"".join(c["delta"].encode("utf-8") for c in relay.calls if not c["clear"])
        self.assertLessEqual(len(total), h.THINKING_MAX_BYTES)
        self.assertGreater(len(total), 15000)
        live.push("ignored after cap")
        self.assertFalse(live.flush())
        live.close(clear=True)
        self.assertEqual(relay.calls[-1]["clear"], True)
        self.assertEqual(relay.calls[-1]["block_id"], block_id)
        self.assertEqual(live.pending, "")
        self.assertEqual(live.used_bytes, 0)

    def test_live_thinking_sender_throttles_updates(self):
        relay = self.ThinkingRelay()
        live = h.LiveThinking(relay, 13, flush_seconds=0.06)
        live.push("a")
        deadline = time.time() + 1.0
        while not relay.calls and time.time() < deadline:
            time.sleep(0.005)
        self.assertEqual(len(relay.calls), 1)
        first_at = time.monotonic()
        live.push("b")
        live.push("c")
        time.sleep(0.025)
        self.assertEqual(len(relay.calls), 1, "updates within the throttle window stay pending")
        while len(relay.calls) < 2 and time.monotonic() - first_at < 1.0:
            time.sleep(0.005)
        self.assertGreaterEqual(len(relay.calls), 2)
        self.assertGreaterEqual(time.monotonic() - first_at, 0.04)
        self.assertEqual("".join(c["delta"] for c in relay.calls if not c["clear"]), "abc")
        live.close(clear=True)
        self.assertEqual(relay.calls[-1]["clear"], True)

    def test_live_thinking_resets_on_provider_retry(self):
        relay = self.ThinkingRelay()
        live = h.LiveThinking(relay, 14, flush_seconds=10)
        live.push("partial")
        live.flush()
        old_block = relay.calls[-1]["block_id"]
        live.reset_attempt()
        self.assertTrue(any(c["clear"] and c["block_id"] == old_block for c in relay.calls))
        live.push("fresh")
        live.flush()
        fresh = [c for c in relay.calls if not c["clear"]][-1]
        self.assertNotEqual(fresh["block_id"], old_block)
        self.assertEqual(fresh["delta"], "fresh")
        self.assertEqual(fresh["seq"], 1)
        live.close(clear=True)

    def test_tool_rounds_use_one_thinking_block_and_reasoning_is_not_saved(self):
        class FakeRelay:
            def __init__(self, responses):
                self.responses = list(responses)
                self.calls = []
            def thinking(self, chat_id, block_id, seq, delta="", clear=False):
                self.calls.append({"chat_id": chat_id, "block_id": block_id, "seq": seq, "delta": delta, "clear": clear})
                return {}
            def request(self, method, path, body=None, timeout=30):
                if self.responses:
                    return self.responses.pop(0)
                return 200, {}
        agent = {**make_agent("Thinking Tool Loop"), "permission": 2}
        agent["_heartbeat"] = type("HB", (), {"activity": "thinking", "set_activity": lambda self, value: setattr(self, "activity", value)})()
        relay = FakeRelay([(200, {"key": {"id": 5, "name": agent["name"], "can_create_chats": False}})])
        chat = {"id": 98, "title": "Thinking", "mode": "free", "quick": True, "participants": [{"name": "Owner"}, {"name": agent["name"]}]}
        messages = [{"id": 1, "author_kind": "owner", "author": "Owner", "body": "Check something", "deleted": False}]
        calls = {"n": 0}
        def fake_provider(agent_arg, model_messages, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                kwargs["on_reasoning"]("Round one ")
                kwargs["on_tool_calls"]()
                return {"content": "", "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "search_memory", "arguments": "{\"query\":\"anything\"}"}}]}, {"total_tokens": 2}
            kwargs["on_reasoning"]("round two")
            kwargs["on_content"]()
            return {"content": "Final answer"}, {"total_tokens": 2}
        with mock.patch.object(h, "provider_chat", side_effect=fake_provider):
            with h.LiveThinking(relay, 98, flush_seconds=10) as live:
                reply, _quote = h.run_tools_and_reply(agent, relay, chat, messages, live_thinking=live)
                live.flush()
        self.assertEqual(reply, "Final answer")
        deltas = [c for c in relay.calls if not c["clear"]]
        self.assertEqual(len({c["block_id"] for c in deltas}), 1, "tool rounds resume the same Thinking block")
        self.assertEqual("".join(c["delta"] for c in deltas), "Round one round two")
        self.assertTrue(relay.calls[-1]["clear"], "live block is cleared when the reply attempt ends")
        audit_text = json.dumps(h.DB.run("SELECT * FROM audit WHERE agent_id=?", (agent["id"],), commit=False, fetch="all"))
        self.assertNotIn("Round one", audit_text)
        self.assertNotIn("round two", audit_text)

    def test_live_thinking_failure_clears_and_non_reasoning_stays_silent(self):
        relay = self.ThinkingRelay()
        with self.assertRaises(RuntimeError):
            with h.LiveThinking(relay, 21, flush_seconds=10) as live:
                live.push("doomed thought")
                live.flush()
                raise RuntimeError("provider failed")
        self.assertTrue(relay.calls[-1]["clear"])
        self.assertEqual(relay.calls[-1]["delta"], "")
        self.assertTrue(live.closed)
        self.assertEqual(live.pending, "")
        self.assertEqual(live.used_bytes, 0)

        relay2 = self.ThinkingRelay()
        agent = self.stream_agent()
        lines = [b'data: {"choices":[{"delta":{"content":"No reasoning here"}}]}\n', b'data: [DONE]\n']
        with h.LiveThinking(relay2, 22, flush_seconds=10) as silent:
            with mock.patch.object(h.socket, "getaddrinfo", return_value=[(h.socket.AF_INET, h.socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]), mock.patch.object(h.urllib.request, "urlopen", return_value=self.Stream(lines)):
                h.provider_chat(agent, [{"role": "user", "content": "hi"}], on_content=lambda: None, on_reasoning=silent.push)
        self.assertEqual(relay2.calls, [], "non-reasoning model produces no thinking events or clear placeholder")

    def test_fallback_reply_discards_partial_reasoning_before_posting(self):
        agent = {**make_agent("Fallback Thinking Tester"), "permission": 1}
        detail = chat_detail(133, [{"id": 60, "author_kind": "owner", "body": "Question", "deleted": False}], title="Quick")
        detail["chat"]["quick"] = True
        posts = []

        def post_handler(body):
            posts.append(body)
            return 201, {"message": {"id": 701}}

        relay = RouteRelay([
            (("GET", "/api/chats/133"), (200, detail)),
            (("POST", "/api/chats/133/messages"), post_handler),
        ])
        instances = []

        class FakeLive:
            def __init__(self, relay_arg, chat_id, *args, **kwargs):
                self.pending = ""
                self.calls = []
                instances.append(self)

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def push(self, delta):
                self.pending += str(delta)

            def reset_attempt(self):
                self.calls.append(("reset", self.pending))
                self.pending = ""

            def flush(self):
                chunk = self.pending
                if not chunk:
                    return False
                self.pending = ""
                self.calls.append(("flush", chunk))
                return True

        def fake_run(agent_arg, relay_arg, chat, messages, **kwargs):
            kwargs["live_thinking"].push("partial doomed thought")
            raise RuntimeError("provider_http_503")

        stat = {"id": 133, "status": "open", "quick": True, "mode": "free", "your_turn": True}
        with mock.patch.object(h, "LiveThinking", FakeLive), mock.patch.object(h, "run_tools_and_reply", side_effect=fake_run), mock.patch.object(h, "extract_after_reply", return_value=None):
            result = h.process_chat(agent, relay, stat)
        self.assertTrue(result)
        self.assertEqual(len(instances), 1)
        self.assertEqual(instances[0].calls, [("reset", "partial doomed thought")], "fallback discards pending reasoning and never flushes it after the reset")
        self.assertEqual(len(posts), 1)
        self.assertIn("couldn't finish that reply", posts[0]["body"])
