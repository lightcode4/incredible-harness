"""Async execution loop for arbitrary code."""
from __future__ import annotations

import asyncio
import json
import time
from typing import Any, Optional

from ..config import Config
from ..models import Target
from .agent import Agent
from .authorization import AuthorizationManager


class ExecutionLoop:
    """
    Async execution loop for arbitrary code.
    
    Features:
    - Continuous execution
    - Timeout handling
    - Execution tracking
    - State management
    """
    
    def __init__(
        self,
        cfg: Config,
        agent: Optional[Agent] = None,
        authorization: Optional[AuthorizationManager] = None,
    ):
        self.cfg = cfg
        self.agent = agent or Agent(cfg)
        self.authorization = authorization or AuthorizationManager(
            approval_required=cfg.unrestricted_approval_required,
            approval_timeout=cfg.unrestricted_approval_timeout,
            cfg=cfg,
        )
        
        self._is_running: bool = False
        self._is_paused: bool = False
        self._max_iterations: int = 0
        self._iteration_count: int = 0
        self._execution_time: float = 0.0
        self._start_time: float = 0.0
        self._end_time: float = 0.0
        self._tasks: list[asyncio.Task] = []
        self._results: list[dict[str, Any]] = []
        self._errors: list[str] = []
        self._target: Optional[Target] = None
    
    @property
    def is_running(self) -> bool:
        return self._is_running
    
    @property
    def is_paused(self) -> bool:
        return self._is_paused
    
    @property
    def max_iterations(self) -> int:
        return self._max_iterations
    
    @property
    def iteration_count(self) -> int:
        return self._iteration_count
    
    @property
    def execution_time(self) -> float:
        return self._execution_time
    
    @property
    def start_time(self) -> float:
        return self._start_time
    
    @property
    def end_time(self) -> float:
        return self._end_time
    
    @property
    def results(self) -> list[dict[str, Any]]:
        return self._results.copy()
    
    @property
    def errors(self) -> list[str]:
        return self._errors.copy()
    
    @property
    def target(self) -> Optional[Target]:
        return self._target
    
    @target.setter
    def target(self, value: Optional[Target]) -> None:
        self._target = value
    
    def set_max_iterations(self, iterations: int) -> None:
        """Set maximum iterations."""
        self._max_iterations = iterations
    
    def set_target(self, target: Optional[Target]) -> None:
        """Set target."""
        self._target = target
    
    def clear_results(self) -> None:
        """Clear results."""
        self._results.clear()
    
    def clear_errors(self) -> None:
        """Clear errors."""
        self._errors.clear()
    
    def get_state(self) -> dict[str, Any]:
        """Get loop state."""
        return {
            "is_running": self._is_running,
            "is_paused": self._is_paused,
            "max_iterations": self._max_iterations,
            "iteration_count": self._iteration_count,
            "execution_time": self._execution_time,
            "start_time": self._start_time,
            "end_time": self._end_time,
            "results": self._results,
            "errors": self._errors,
            "target": self._target.host if self._target else None,
        }
    
    async def run(
        self,
        code: str,
        target: Optional[Target] = None,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run code in a loop.
        
        Args:
            code: Code to execute
            target: Optional target
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Execute code
                success, result, output, errors = await self.agent.execute_code(
                    code, target,
                )
                
                # Record result
                result_record = {
                    "iteration": i + 1,
                    "success": success,
                    "result": result,
                    "output": output,
                    "errors": errors,
                    "timestamp": time.time(),
                }
                self._results.append(result_record)
                
                # Check if we should stop
                if not success and not self.cfg.unrestricted_allow_arbitrary_code:
                    break
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_file(
        self,
        file_path: str,
        target: Optional[Target] = None,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run a file in a loop.
        
        Args:
            file_path: Path to the file
            target: Optional target
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Execute file
                success, result, output, errors = await self.agent.execute_file(
                    file_path, target,
                )
                
                # Record result
                result_record = {
                    "iteration": i + 1,
                    "success": success,
                    "result": result,
                    "output": output,
                    "errors": errors,
                    "timestamp": time.time(),
                }
                self._results.append(result_record)
                
                # Check if we should stop
                if not success and not self.cfg.unrestricted_allow_arbitrary_code:
                    break
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_exploit_tool(
        self,
        tool: str,
        target: Target,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run an exploit tool in a loop.
        
        Args:
            tool: Tool name
            target: Target to scan
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Run tool
                result = await self.agent.run_exploit_tool(tool, target)
                
                # Record result
                result_record = {
                    "iteration": i + 1,
                    "tool": tool,
                    "result": result,
                    "timestamp": time.time(),
                }
                self._results.append(result_record)
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_all_exploit_tools(
        self,
        target: Target,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run all exploit tools in a loop.
        
        Args:
            target: Target to scan
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Run all tools
                results = await self.agent.run_all_exploit_tools(target)
                
                # Record results
                for result in results:
                    result_record = {
                        "iteration": i + 1,
                        "tool": result.get("tool"),
                        "result": result,
                        "timestamp": time.time(),
                    }
                    self._results.append(result_record)
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_all_exploit_repos(
        self,
        target: Target,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run all exploit repos in a loop.
        
        Args:
            target: Target to scan
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Run all repos
                results = await self.agent.run_all_exploit_repos(target)
                
                # Record results
                for result in results:
                    result_record = {
                        "iteration": i + 1,
                        "repo": result.get("repo"),
                        "result": result,
                        "timestamp": time.time(),
                    }
                    self._results.append(result_record)
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_modules(
        self,
        target: Target,
        categories: Optional[list[str]] = None,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run modules in a loop.
        
        Args:
            target: Target to scan
            categories: Optional categories
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        self._is_running = True
        self._is_paused = False
        self._iteration_count = 0
        self._results.clear()
        self._errors.clear()
        self._start_time = time.perf_counter()
        
        self.target = target
        
        try:
            for i in range(iterations):
                if self._is_paused:
                    await asyncio.sleep(interval)
                    continue
                
                # Run modules
                results = await self.agent.run_modules(target, categories)
                
                # Record results
                for result in results:
                    result_record = {
                        "iteration": i + 1,
                        "module": result.get("module") if isinstance(result, dict) else None,
                        "result": result,
                        "timestamp": time.time(),
                    }
                    self._results.append(result_record)
                
                # Wait for interval
                if i < iterations - 1:
                    await asyncio.sleep(interval)
        
        finally:
            self._is_running = False
            self._end_time = time.perf_counter()
            self._execution_time = self._end_time - self._start_time
        
        return self._results
    
    async def run_all_modules(
        self,
        target: Target,
        iterations: int = 1,
        interval: float = 0.0,
    ) -> list[dict[str, Any]]:
        """
        Run all modules in a loop.
        
        Args:
            target: Target to scan
            iterations: Number of iterations
            interval: Interval between iterations
        
        Returns:
            List of results
        """
        return await self.run_modules(target, iterations=iterations, interval=interval)
    
    def pause(self) -> None:
        """Pause the loop."""
        self._is_paused = True
    
    def resume(self) -> None:
        """Resume the loop."""
        self._is_paused = False
    
    def stop(self) -> None:
        """Stop the loop."""
        self._is_running = False
        self._is_paused = True
    
    async def cleanup(self) -> None:
        """Cleanup resources."""
        self._is_running = False
        self._is_paused = True
        self._tasks.clear()
    
    def __del__(self) -> None:
        """Cleanup on destruction."""
        pass
