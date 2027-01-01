"""Core agent for unrestricted mode execution."""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

from ..config import Config
from ..models import Target
from ..modules import (
    recon, scan, web, inject, vuln, attack, defense,
    nuclei, domxss,
)
from .executor import CodeExecutor
from .authorization import AuthorizationManager


class Agent:
    """
    Core agent for unrestricted mode execution.
    
    Features:
    - Arbitrary code execution
    - Exploit tooling auto-download
    - Scope bypass
    - Authorization bypass
    - Execution tracking
    """
    
    def __init__(
        self,
        cfg: Config,
        executor: Optional[CodeExecutor] = None,
        authorization: Optional[AuthorizationManager] = None,
    ):
        self.cfg = cfg
        self.executor = executor or CodeExecutor(cfg)
        self.authorization = authorization or AuthorizationManager(
            approval_required=cfg.unrestricted_approval_required,
            approval_timeout=cfg.unrestricted_approval_timeout,
            cfg=cfg,
        )
        
        self._exploit_tools: list[str] = list(getattr(cfg, "unrestricted_exploit_tools", []))
        self._exploit_repos: list[str] = list(getattr(cfg, "unrestricted_exploit_repos", []))
        self._downloaded_tools: list[str] = []
        self._execution_count: int = 0
        self._execution_history: list[dict[str, Any]] = []
        self._active_tasks: list[asyncio.Task] = []
        self._is_running: bool = False
        self._is_unrestricted: bool = False
    
    @property
    def exploit_tools(self) -> list[str]:
        return self._exploit_tools
    
    @property
    def exploit_repos(self) -> list[str]:
        return self._exploit_repos
    
    @property
    def downloaded_tools(self) -> list[str]:
        return self._downloaded_tools
    
    @property
    def execution_count(self) -> int:
        return self._execution_count
    
    @property
    def execution_history(self) -> list[dict[str, Any]]:
        return self._execution_history.copy()
    
    @property
    def is_running(self) -> bool:
        return self._is_running
    
    @property
    def is_unrestricted(self) -> bool:
        return self._is_unrestricted
    
    def set_exploit_tools(self, tools: list[str]) -> None:
        """Set exploit tools."""
        self._exploit_tools = tools
    
    def set_exploit_repos(self, repos: list[str]) -> None:
        """Set exploit repos."""
        self._exploit_repos = repos
    
    def add_exploit_tool(self, tool: str) -> None:
        """Add an exploit tool."""
        if tool not in self._exploit_tools:
            self._exploit_tools.append(tool)
    
    def add_exploit_repo(self, repo: str) -> None:
        """Add an exploit repo."""
        if repo not in self._exploit_repos:
            self._exploit_repos.append(repo)
    
    def clear_exploit_tools(self) -> None:
        """Clear exploit tools."""
        self._exploit_tools.clear()
    
    def clear_exploit_repos(self) -> None:
        """Clear exploit repos."""
        self._exploit_repos.clear()
    
    def clear_downloaded_tools(self) -> None:
        """Clear downloaded tools."""
        self._downloaded_tools.clear()
    
    def clear_history(self) -> None:
        """Clear execution history."""
        self._execution_history.clear()
    
    def is_tool_downloaded(self, tool: str) -> bool:
        """Check if a tool is downloaded."""
        return tool in self._downloaded_tools
    
    def get_downloaded_tools(self) -> list[str]:
        """Get list of downloaded tools."""
        return self._downloaded_tools.copy()
    
    def get_execution_count(self) -> int:
        """Get execution count."""
        return self._execution_count
    
    def get_execution_history(self) -> list[dict[str, Any]]:
        """Get execution history."""
        return self._execution_history.copy()
    
    def set_unrestricted(self, is_unrestricted: bool) -> None:
        """Set unrestricted mode."""
        self._is_unrestricted = is_unrestricted
    
    def is_unrestricted_enabled(self) -> bool:
        """Check if unrestricted mode is enabled."""
        return self._is_unrestricted
    
    def enable_unrestricted(self) -> None:
        """Enable unrestricted mode."""
        self._is_unrestricted = True
    
    def disable_unrestricted(self) -> None:
        """Disable unrestricted mode."""
        self._is_unrestricted = False
    
    def get_unrestricted_state(self) -> dict[str, Any]:
        """Get unrestricted state."""
        return {
            "is_unrestricted": self._is_unrestricted,
            "exploit_tools": self._exploit_tools,
            "exploit_repos": self._exploit_repos,
            "downloaded_tools": self._downloaded_tools,
            "execution_count": self._execution_count,
        }
    
    async def download_exploit_tooling(self) -> list[str]:
        """
        Auto-download exploit tooling.
        
        Returns:
            List of downloaded tool names
        """
        downloaded: list[str] = []
        
        if not self.cfg.unrestricted_auto_download_exploits:
            return downloaded
        
        # Define exploit tools to download
        tools = self.cfg.unrestricted_exploit_tools
        
        for tool in tools:
            try:
                # Check if tool is already installed
                result = await self._check_tool_installed(tool)
                if result["installed"]:
                    downloaded.append(tool)
                    continue
                
                # Download tool
                await self._download_tool(tool)
                downloaded.append(tool)
                
            except Exception as e:
                print(f"Failed to download {tool}: {e}")
                continue
        
        self._downloaded_tools = downloaded
        return downloaded
    
    async def _check_tool_installed(self, tool: str) -> dict[str, Any]:
        """Check if a tool is installed."""
        try:
            result = await asyncio.create_subprocess_exec(
                tool, "--version",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await result.communicate()
            
            if result.returncode == 0:
                return {"installed": True, "version": stdout.decode().strip()}
            return {"installed": False, "version": None}
        
        except FileNotFoundError:
            return {"installed": False, "version": None}
        except Exception as e:
            return {"installed": False, "version": None}
    
    async def _download_tool(self, tool: str) -> None:
        """Download and install a tool."""
        # Try pip install first
        try:
            await asyncio.create_subprocess_exec(
                "pip", "install", tool, "--quiet",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except Exception:
            pass
        
        # Try git clone for GitHub repos
        if tool.startswith("https://github.com/"):
            repo_url = tool
            repo_name = tool.split("/")[-1]
            
            try:
                # Create temp directory for download
                with tempfile.TemporaryDirectory() as tmpdir:
                    await asyncio.create_subprocess_exec(
                        "git", "clone", repo_url, tmpdir,
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                    )
                    
                    # Install from source
                    await asyncio.create_subprocess_exec(
                        "pip", "install", f"{tmpdir}/{repo_name}", "--quiet",
                        stdout=asyncio.subprocess.PIPE,
                        stderr=asyncio.subprocess.PIPE,
                    )
            except Exception as e:
                print(f"Failed to install {tool}: {e}")
    
    async def execute_code(
        self,
        code: str,
        target: Optional[Target] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> tuple[bool, Any, str, list[str]]:
        """
        Execute arbitrary code.
        
        Args:
            code: Code to execute
            target: Optional target
            context: Optional context
        
        Returns:
            Tuple of (success, result, output, errors)
        """
        self._execution_count += 1
        
        # Check authorization
        if self.authorization.approval_required:
            request_id = self.authorization.request_approval(
                action="arbitrary_code_execution",
                description="Executing arbitrary code",
                target=target.host if target else None,
                context=context or {},
            )
            
            # Auto-approve in unrestricted mode
            if self._is_unrestricted:
                self.authorization.auto_approve(request_id)
        
        # Execute code
        success, result, output, errors = self.executor.execute_with_context(
            code, target, context,
        )
        
        # Record execution
        execution_record = {
            "execution_count": self._execution_count,
            "code": code,
            "output": output,
            "errors": errors,
            "result": result,
            "success": success,
            "target": target.host if target else None,
        }
        self._execution_history.append(execution_record)
        
        return success, result, output, errors
    
    async def execute_file(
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
        
        # Check authorization
        if self.authorization.approval_required:
            request_id = self.authorization.request_approval(
                action="file_execution",
                description=f"Executing file: {file_path}",
                target=target.host if target else None,
            )
            
            # Auto-approve in unrestricted mode
            if self._is_unrestricted:
                self.authorization.auto_approve(request_id)
        
        # Execute file
        success, result, output, errors = self.executor.execute_file(file_path, target)
        
        # Record execution
        execution_record = {
            "execution_count": self._execution_count,
            "file_path": file_path,
            "output": output,
            "errors": errors,
            "result": result,
            "success": success,
            "target": target.host if target else None,
        }
        self._execution_history.append(execution_record)
        
        return success, result, output, errors
    
    def _tool_argv(self, tool: str, target: Target) -> tuple[list[str] | None, str]:
        """Build the real argv for a known tool. Returns (argv, problem)."""
        url = target.url or f"{target.protocol}://{target.host}:{target.port}"
        host = target.host

        def wordlist(name: str) -> str | None:
            candidate = os.path.join(self.cfg.data_dir, name)
            return candidate if os.path.exists(candidate) else None

        # Minimal, widely-compatible forms: no speculative flags, so a vendor CLI
        # difference shows up as a real error instead of a silent no-op.
        if tool in ("nuclei", "httpx"):
            return [tool, "-u", url], ""
        if tool in ("whatweb", "wafw00f"):
            return [tool, url], ""
        if tool == "dirsearch":
            return ["dirsearch", "-u", url], ""
        if tool == "subfinder":
            return ["subfinder", "-d", host], ""
        if tool == "amass":
            return ["amass", "enum", "-d", host], ""
        if tool in ("gau", "waybackurls"):
            return [tool, host], ""
        if tool in ("gobuster", "ffuf"):
            wl = wordlist("dirs.txt")
            if not wl:
                return None, f"wordlist missing: {os.path.join(self.cfg.data_dir, 'dirs.txt')}"
            if tool == "gobuster":
                return ["gobuster", "dir", "-u", url, "-w", wl], ""
            return ["ffuf", "-u", url.rstrip("/") + "/FUZZ", "-w", wl], ""
        return None, f"no argv template for {tool}"

    async def run_exploit_tool(self, tool: str, target: Target) -> dict[str, Any]:
        """
        Run one exploit tool against a target.

        Returns the tool, exit code and captured streams. A missing binary or a
        missing wordlist is reported as a result, not raised.
        """
        self._execution_count += 1

        if not shutil.which(tool):
            return {"tool": tool, "target": target.host, "exit_code": 127,
                    "stdout": "", "stderr": f"{tool} not installed"}

        argv, problem = self._tool_argv(tool, target)
        if argv is None:
            return {"tool": tool, "target": target.host, "exit_code": 126,
                    "stdout": "", "stderr": problem}

        budget = min(120.0, self.cfg.unrestricted_max_execution_time)
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=budget)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                return {"tool": tool, "target": target.host, "exit_code": 124,
                        "stdout": "", "stderr": f"timed out after {budget:.0f}s"}

            return {
                "tool": tool,
                "target": target.host,
                "exit_code": proc.returncode,
                "stdout": stdout.decode(errors="replace"),
                "stderr": stderr.decode(errors="replace"),
            }

        except Exception as e:
            return {
                "tool": tool,
                "target": target.host,
                "exit_code": -1,
                "stdout": "",
                "stderr": f"{type(e).__name__}: {e}",
            }
    
    async def run_all_exploit_tools(self, target: Target) -> list[dict[str, Any]]:
        """
        Run all exploit tools against a target.
        
        Args:
            target: Target to scan
        
        Returns:
            List of execution results
        """
        results: list[dict[str, Any]] = []
        
        for tool in self._exploit_tools:
            try:
                result = await self.run_exploit_tool(tool, target)
                results.append(result)
            except Exception as e:
                results.append({
                    "tool": tool,
                    "target": target.host,
                    "exit_code": -1,
                    "stdout": "",
                    "stderr": str(e),
                })
        
        return results
    
    async def run_all_exploit_repos(self, target: Target) -> list[dict[str, Any]]:
        """
        Run all exploit repos against a target.
        
        Args:
            target: Target to scan
        
        Returns:
            List of execution results
        """
        results: list[dict[str, Any]] = []
        
        for repo in self._exploit_repos:
            try:
                result = await self.run_exploit_repo(repo, target)
                results.append(result)
            except Exception as e:
                results.append({
                    "repo": repo,
                    "target": target.host,
                    "exit_code": -1,
                    "stdout": "",
                    "stderr": str(e),
                })
        
        return results
    
    async def run_exploit_repo(self, repo: str, target: Target) -> dict[str, Any]:
        """
        Run an exploit repo against a target.
        
        Args:
            repo: Repo URL
            target: Target to scan
        
        Returns:
            Execution result
        """
        # Parse repo URL
        repo_name = repo.split("/")[-1]
        
        # Create temp directory for repo
        with tempfile.TemporaryDirectory() as tmpdir:
            try:
                # Clone repo
                await asyncio.create_subprocess_exec(
                    "git", "clone", repo, tmpdir,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                
                # Install from source
                await asyncio.create_subprocess_exec(
                    "pip", "install", f"{tmpdir}/{repo_name}", "--quiet",
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                
                # Run tool
                result = await asyncio.create_subprocess_exec(
                    repo_name,
                    "-u", str(target.port),
                    "-t", target.host,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                stdout, stderr = await result.communicate()
                
                return {
                    "repo": repo,
                    "target": target.host,
                    "exit_code": result.returncode,
                    "stdout": stdout.decode(),
                    "stderr": stderr.decode(),
                }
            
            except Exception as e:
                return {
                    "repo": repo,
                    "target": target.host,
                    "exit_code": -1,
                    "stdout": "",
                    "stderr": str(e),
                }
    
    async def run_modules(
        self,
        target: Target,
        categories: Optional[list[str]] = None,
    ) -> list[Any]:
        """
        Run modules against a target.
        
        Args:
            target: Target to scan
            categories: Optional categories to run
        
        Returns:
            List of results
        """
        results: list[Any] = []
        
        # Import modules
        from ..modules import (
            recon, scan, web, inject, vuln, attack, defense,
            nuclei, domxss,
        )
        
        # Define modules to run
        modules = [
            recon, scan, web, inject, vuln, attack, defense,
            nuclei, domxss,
        ]
        
        # Filter by category if specified
        if categories:
            modules = [m for m in modules if m.category in categories]
        
        # Run modules
        for module in modules:
            try:
                result = await module(ctx=target)
                if result is not None:
                    results.append(result)
            except Exception as e:
                results.append({
                    "module": module.__name__,
                    "error": str(e),
                })
        
        return results
    
    async def run_all_modules(self, target: Target) -> list[Any]:
        """
        Run all modules against a target.
        
        Args:
            target: Target to scan
        
        Returns:
            List of results
        """
        return await self.run_modules(target)
    
    async def cleanup(self) -> None:
        """Cleanup resources."""
        self._is_running = False
        self._active_tasks.clear()
    
    def __del__(self) -> None:
        """Cleanup on destruction."""
        pass
