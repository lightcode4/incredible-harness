"""Executor for running arbitrary code."""
from __future__ import annotations

import ast
import builtins
import contextlib
import io
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

from ..config import Config
from ..models import Target


def _safe_ctx(ctx: dict) -> dict:
    """JSON-safe view of an execution context: no live objects, no function handles."""
    target = ctx.get("target")
    safe: dict = {"keys": sorted(k for k in ctx if not k.startswith("_"))}
    if target is not None:
        safe["target"] = {
            "host": getattr(target, "host", ""),
            "port": getattr(target, "port", 0),
            "protocol": getattr(target, "protocol", ""),
            "url": getattr(target, "url", ""),
        }
    return safe


class CodeExecutor:
    """
    Executor for running arbitrary code.
    
    Features:
    - Python code execution
    - File execution
    - Context injection
    - Timeout handling
    - Error handling
    """
    
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self._sandbox: Optional[tempfile.TemporaryDirectory] = None
        self._execution_count: int = 0
        self._execution_history: list[dict[str, Any]] = []
    
    @property
    def execution_count(self) -> int:
        return self._execution_count
    
    @property
    def execution_history(self) -> list[dict[str, Any]]:
        return self._execution_history.copy()
    
    def clear_history(self) -> None:
        """Clear execution history."""
        self._execution_history.clear()
    
    def get_state(self) -> dict[str, Any]:
        """Get executor state."""
        return {
            "execution_count": self._execution_count,
            "execution_history": self._execution_history,
        }
    
    def execute_with_context(
        self,
        code: str,
        target: Optional[Target] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> tuple[bool, Any, str, list[str]]:
        """
        Execute Python code with context.
        
        Args:
            code: Python code to execute
            target: Optional target
            context: Optional context dictionary
        
        Returns:
            Tuple of (success, result, output, errors)
        """
        self._execution_count += 1
        
        # Prepare context
        ctx = {
            "target": target,
            "config": self.cfg,
            "time": time.time(),
            "os": os,
            "sys": sys,
            "json": json,
            "ast": ast,
            "Path": Path,
            "tempfile": tempfile,
        }
        
        # Add target-specific context
        if target:
            ctx["target_host"] = target.host
            ctx["target_port"] = target.port
            ctx["target_url"] = target.url
            ctx["target_kind"] = target.kind
        
        # Add custom context
        if context:
            ctx.update(context)
        
        # Execute code: statements with real builtins, stdout captured, `result` if set
        buffer = io.StringIO()
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                self._sandbox = tmpdir
                sys.path.insert(0, tmpdir)

                namespace = dict(ctx)
                namespace["__builtins__"] = builtins
                namespace["__name__"] = "__lc4_unrestricted__"

                with contextlib.redirect_stdout(buffer):
                    try:
                        exec(compile(code, "<unrestricted>", "exec"), namespace)
                        result = namespace.get("result")
                    except SyntaxError:
                        result = eval(compile(code, "<unrestricted>", "eval"), namespace)

                output = json.dumps({
                    "success": True,
                    "result": repr(result),
                    "stdout": buffer.getvalue(),
                    "context": _safe_ctx(ctx),
                })

                errors = []

                self._record_execution(code, result, output, errors, target)

                return True, result, output, errors

        except Exception as e:
            output = json.dumps({
                "success": False,
                "error": f"{type(e).__name__}: {e}",
                "stdout": buffer.getvalue(),
                "context": _safe_ctx(ctx),
            })

            errors = [f"{type(e).__name__}: {e}"]

            self._record_execution(code, None, output, errors, target)

            return False, None, output, errors
    
    def execute_file(
        self,
        file_path: str,
        target: Optional[Target] = None,
    ) -> tuple[bool, Any, str, list[str]]:
        """
        Execute a Python file.
        
        Args:
            file_path: Path to the Python file
            target: Optional target
        
        Returns:
            Tuple of (success, result, output, errors)
        """
        self._execution_count += 1
        
        # Prepare context
        ctx = {
            "target": target,
            "config": self.cfg,
            "time": time.time(),
            "os": os,
            "sys": sys,
            "json": json,
            "ast": ast,
            "Path": Path,
            "tempfile": tempfile,
        }
        
        # Add target-specific context
        if target:
            ctx["target_host"] = target.host
            ctx["target_port"] = target.port
            ctx["target_url"] = target.url
            ctx["target_kind"] = target.kind
        
        # Execute file
        try:
            # Create sandbox
            with tempfile.TemporaryDirectory() as tmpdir:
                self._sandbox = tmpdir
                
                # Copy file to sandbox
                src_path = Path(file_path)
                dst_path = Path(tmpdir) / src_path.name
                import shutil
                shutil.copy2(file_path, dst_path)
                
                # Add temp dir to path
                sys.path.insert(0, tmpdir)
                
                # Execute file
                result = __import__(dst_path.stem, fromlist=[""])
                
                output = json.dumps({
                    "success": True,
                    "result": result,
                    "file": file_path,
                })
                
                errors = []
                
                # Record execution
                self._record_execution(file_path, result, output, errors, target)
                
                return True, result, output, errors
        
        except Exception as e:
            output = json.dumps({
                "success": False,
                "error": str(e),
                "file": file_path,
            })
            
            errors = [str(e)]
            
            # Record execution
            self._record_execution(file_path, None, output, errors, target)
            
            return False, None, output, errors
    
    def execute_script(
        self,
        script: str,
        target: Optional[Target] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> tuple[bool, Any, str, list[str]]:
        """
        Execute a shell script.
        
        Args:
            script: Shell script to execute
            target: Optional target
            context: Optional context dictionary
        
        Returns:
            Tuple of (success, result, output, errors)
        """
        self._execution_count += 1
        
        # Prepare context
        ctx = {
            "target": target,
            "config": self.cfg,
            "time": time.time(),
            "os": os,
            "sys": sys,
            "json": json,
            "ast": ast,
            "Path": Path,
            "tempfile": tempfile,
        }
        
        # Add target-specific context
        if target:
            ctx["target_host"] = target.host
            ctx["target_port"] = target.port
            ctx["target_url"] = target.url
            ctx["target_kind"] = target.kind
        
        # Add custom context
        if context:
            ctx.update(context)
        
        # Execute script
        try:
            result = eval(script, {"__builtins__": {}}, ctx)
            
            output = json.dumps({
                "success": True,
                "result": result,
                "context": _safe_ctx(ctx),
            })
            
            errors = []
            
            # Record execution
            self._record_execution(script, result, output, errors, target)
            
            return True, result, output, errors
        
        except Exception as e:
            output = json.dumps({
                "success": False,
                "error": str(e),
                "context": _safe_ctx(ctx),
            })
            
            errors = [str(e)]
            
            # Record execution
            self._record_execution(script, None, output, errors, target)
            
            return False, None, output, errors
    
    def execute_python_code(
        self,
        code: str,
        target: Optional[Target] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> tuple[bool, Any, str, list[str]]:
        """
        Execute Python code using exec.
        
        Args:
            code: Python code to execute
            target: Optional target
            context: Optional context dictionary
        
        Returns:
            Tuple of (success, result, output, errors)
        """
        self._execution_count += 1
        
        # Prepare context
        ctx = {
            "target": target,
            "config": self.cfg,
            "time": time.time(),
            "os": os,
            "sys": sys,
            "json": json,
            "ast": ast,
            "Path": Path,
            "tempfile": tempfile,
        }
        
        # Add target-specific context
        if target:
            ctx["target_host"] = target.host
            ctx["target_port"] = target.port
            ctx["target_url"] = target.url
            ctx["target_kind"] = target.kind
        
        # Add custom context
        if context:
            ctx.update(context)
        
        # Execute code
        try:
            # Create sandbox
            with tempfile.TemporaryDirectory() as tmpdir:
                self._sandbox = tmpdir
                
                # Add temp dir to path
                sys.path.insert(0, tmpdir)
                
                # Execute code
                exec(code, {"__builtins__": {}}, ctx)
                
                output = json.dumps({
                    "success": True,
                    "result": ctx.get("result"),
                    "context": _safe_ctx(ctx),
                })
                
                errors = []
                
                # Record execution
                self._record_execution(code, ctx.get("result"), output, errors, target)
                
                return True, ctx.get("result"), output, errors
        
        except Exception as e:
            output = json.dumps({
                "success": False,
                "error": str(e),
                "context": _safe_ctx(ctx),
            })
            
            errors = [str(e)]
            
            # Record execution
            self._record_execution(code, None, output, errors, target)
            
            return False, None, output, errors
    
    def _record_execution(
        self,
        code: str,
        result: Any,
        output: str,
        errors: list[str],
        target: Optional[Target],
    ) -> None:
        """Record execution."""
        execution_record = {
            "execution_count": self._execution_count,
            "code": code,
            "result": result,
            "output": output,
            "errors": errors,
            "target": target.host if target else None,
            "timestamp": time.time(),
        }
        self._execution_history.append(execution_record)
    
    def get_execution_history(self) -> list[dict[str, Any]]:
        """Get execution history."""
        return self._execution_history.copy()
    
    def get_last_execution(self) -> Optional[dict[str, Any]]:
        """Get last execution record."""
        if self._execution_history:
            return self._execution_history[-1]
        return None
    
    def clear_execution_history(self) -> None:
        """Clear execution history."""
        self._execution_history.clear()
    
    def __del__(self) -> None:
        """Cleanup on destruction."""
        if self._sandbox:
            try:
                self._sandbox.cleanup()
            except Exception:
                pass
