from datetime import datetime, timezone
import importlib
import pytest
from app.v2.db import DB


def test_background_attempt_limits_survive_restart_and_do_not_affect_foreground(tmp_path):
    module=importlib.import_module("app.v3.content_budget")
    db=DB(str(tmp_path/"budget.db"));db.init()
    try:
        module.configure(db,{"llm_limit":2,"search_limit":1})
        now=datetime(2026,11,15,17,tzinfo=timezone.utc)
        assert module.reserve("llm",now=now) is None
        with module.scope(db):
            module.reserve("llm",now=now);module.reserve("llm",now=now)
            with pytest.raises(module.BudgetExhausted):module.reserve("llm",now=now)
            module.reserve("search",now=now)
            with pytest.raises(module.BudgetExhausted):module.reserve("search",now=now)
        db.close();db=DB(str(tmp_path/"budget.db"));db.init()
        assert module.status(db,now=now)["day"] == "2026-11-16"
        with module.scope(db):
            with pytest.raises(module.BudgetExhausted):module.reserve("llm",now=now)
    finally:db.close()


def test_pooled_native_search_respects_same_background_llm_attempt_limit(tmp_path,monkeypatch):
    import asyncio
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    from app.v3 import content_budget
    from app.websearch import transports
    db=DB(str(tmp_path/'native-budget.db'));db.init()
    class Lease:
        options={};base_url='https://example.com/v1';api_key='synthetic';model='demo'
        def success(self):pass
        def failure(self,**kwargs):pass
    class Pool:
        def applies(self,*args):return True
        def available(self,*args):return True
        @asynccontextmanager
        async def lease(self,*args,**kwargs):yield Lease()
    called=[]
    async def native(*args,**kwargs):called.append(True);return []
    monkeypatch.setattr(transports,'_native',native)
    llm=SimpleNamespace(cfg=SimpleNamespace(base_url='https://example.com/v1',model='demo'),provider_pool=Pool())
    try:
        content_budget.configure(db,{'llm_limit':1})
        with content_budget.scope(db):
            content_budget.reserve('llm')
            with pytest.raises(content_budget.BudgetExhausted):
                asyncio.run(transports.native_search(llm,'news',protocol='openai_responses',timeout=3))
        assert called==[]
    finally:db.close()
