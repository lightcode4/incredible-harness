#!/usr/bin/env python3
"""Test script for unrestricted mode functionality."""
from __future__ import annotations

import asyncio
from lightcode4 import Config, ScanEngine, Agent
from lightcode4.agent.authorization import AuthorizationManager
from lightcode4.agent.executor import CodeExecutor


def test_config_unrestricted_flags():
    """Test that Config has all unrestricted mode flags."""
    cfg = Config()
    
    assert hasattr(cfg, 'unrestricted_enabled'), "Config missing unrestricted_enabled"
    assert hasattr(cfg, 'unrestricted_bypass_scope'), "Config missing unrestricted_bypass_scope"
    assert hasattr(cfg, 'unrestricted_bypass_authorization'), "Config missing unrestricted_bypass_authorization"
    assert hasattr(cfg, 'unrestricted_auto_download_exploits'), "Config missing unrestricted_auto_download_exploits"
    assert hasattr(cfg, 'unrestricted_approval_required'), "Config missing unrestricted_approval_required"
    assert hasattr(cfg, 'unrestricted_approval_timeout'), "Config missing unrestricted_approval_timeout"
    assert hasattr(cfg, 'unrestricted_max_execution_time'), "Config missing unrestricted_max_execution_time"
    assert hasattr(cfg, 'unrestricted_allow_arbitrary_code'), "Config missing unrestricted_allow_arbitrary_code"
    assert hasattr(cfg, 'unrestricted_exploit_repos'), "Config missing unrestricted_exploit_repos"
    assert hasattr(cfg, 'unrestricted_exploit_tools'), "Config missing unrestricted_exploit_tools"
    
    print("✓ Config unrestricted flags present")


def test_engine_unrestricted_mode():
    """Test that ScanEngine has unrestricted mode methods."""
    cfg = Config()
    engine = ScanEngine(cfg)
    
    assert hasattr(engine, 'enable_unrestricted_mode'), "ScanEngine missing enable_unrestricted_mode"
    assert hasattr(engine, 'disable_unrestricted_mode'), "ScanEngine missing disable_unrestricted_mode"
    assert hasattr(engine, 'is_unrestricted_mode'), "ScanEngine missing is_unrestricted_mode"
    
    # Test enable/disable
    engine.enable_unrestricted_mode(scope_bypass=True, authorization_bypass=True)
    assert engine.is_unrestricted_mode(), "Engine not in unrestricted mode after enable"
    
    engine.disable_unrestricted_mode()
    assert not engine.is_unrestricted_mode(), "Engine still in unrestricted mode after disable"
    
    print("✓ ScanEngine unrestricted mode methods work")


def test_agent_unrestricted_mode():
    """Test that Agent has unrestricted mode methods."""
    cfg = Config()
    cfg.unrestricted_enabled = True
    cfg.unrestricted_approval_required = False  # No-approval mode
    
    agent = Agent(cfg)
    
    assert hasattr(agent, 'enable_unrestricted'), "Agent missing enable_unrestricted"
    assert hasattr(agent, 'disable_unrestricted'), "Agent missing disable_unrestricted"
    assert hasattr(agent, 'is_unrestricted'), "Agent missing is_unrestricted"
    assert hasattr(agent, 'get_unrestricted_state'), "Agent missing get_unrestricted_state"
    assert hasattr(agent, 'get_execution_history'), "Agent missing get_execution_history"
    assert hasattr(agent, 'execute_code'), "Agent missing execute_code"
    assert hasattr(agent, 'download_exploit_tooling'), "Agent missing download_exploit_tooling"
    
    # Test enable/disable
    agent.enable_unrestricted()
    assert agent.is_unrestricted_enabled(), "Agent not in unrestricted mode after enable"
    
    agent.disable_unrestricted()
    assert not agent.is_unrestricted_enabled(), "Agent still in unrestricted mode after disable"
    
    print("✓ Agent unrestricted mode methods work")


def test_authorization_manager():
    """Test AuthorizationManager approval/no-approval modes."""
    cfg = Config()
    cfg.unrestricted_approval_required = False
    
    # Test approval mode
    auth_mgr = AuthorizationManager(approval_required=True, approval_timeout=300.0, cfg=cfg)
    assert auth_mgr.approval_required, "AuthorizationManager not in approval mode"
    
    # Test no-approval mode
    auth_mgr_no_approval = AuthorizationManager(approval_required=False, approval_timeout=300.0, cfg=cfg)
    assert not auth_mgr_no_approval.approval_required, "AuthorizationManager in approval mode when it shouldn't be"
    
    print("✓ AuthorizationManager approval/no-approval modes work")


def test_executor():
    """Test CodeExecutor basic functionality."""
    cfg = Config()
    executor = CodeExecutor(cfg)
    
    assert hasattr(executor, 'execute_with_context'), "CodeExecutor missing execute_with_context method"
    assert hasattr(executor, 'execution_count'), "CodeExecutor missing execution_count property"
    assert hasattr(executor, 'execution_history'), "CodeExecutor missing execution_history property"
    assert hasattr(executor, 'clear_history'), "CodeExecutor missing clear_history method"
    assert hasattr(executor, 'get_state'), "CodeExecutor missing get_state method"
    
    print("✓ CodeExecutor methods present")


async def test_async_execution():
    """Test async execution loop."""
    cfg = Config()
    cfg.unrestricted_enabled = True
    cfg.unrestricted_approval_required = False
    
    agent = Agent(cfg)
    agent.enable_unrestricted()
    
    # Test that async methods exist
    assert hasattr(agent, 'run_all_modules'), "Agent missing run_all_modules"
    
    print("✓ Async execution methods present")


def main():
    """Run all tests."""
    print("Testing unrestricted mode implementation...\n")
    
    test_config_unrestricted_flags()
    test_engine_unrestricted_mode()
    test_agent_unrestricted_mode()
    test_authorization_manager()
    test_executor()
    asyncio.run(test_async_execution())
    
    print("\n✓ All unrestricted mode tests passed!")


if __name__ == "__main__":
    main()
