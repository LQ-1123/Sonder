def test_disabling_dotenv_also_disables_settings_dotenv_source(tmp_path, monkeypatch):
    from app.config import get_settings
    monkeypatch.chdir(tmp_path)
    (tmp_path / ".env").write_text("JPUSH_APP_KEY=must-not-load\nJPUSH_MASTER_SECRET=must-not-load\n", encoding="utf-8")
    monkeypatch.setenv("SE_LOAD_DOTENV", "0")
    monkeypatch.delenv("JPUSH_APP_KEY", raising=False)
    monkeypatch.delenv("JPUSH_MASTER_SECRET", raising=False)
    get_settings.cache_clear()
    try:
        settings = get_settings()
        assert settings.jpush_app_key == ""
        assert settings.jpush_master_secret == ""
    finally:
        get_settings.cache_clear()
