"""Approval/no-approval switch logic."""
from __future__ import annotations

import asyncio
import time
from typing import Any, Optional

from ..config import Config


class AuthorizationManager:
    """
    Authorization manager for unrestricted mode.
    
    Features:
    - Approval required mode
    - No-approval mode
    - Timeout handling
    - Execution tracking
    - Authorization state
    """
    
    def __init__(
        self,
        approval_required: bool = True,
        approval_timeout: float = 300.0,
        cfg: Optional[Config] = None,
    ):
        self._approval_required: bool = approval_required
        self._approval_timeout: float = approval_timeout
        self.cfg = cfg
        
        self._pending_approvals: dict[str, dict[str, Any]] = {}
        self._approved_actions: list[dict[str, Any]] = []
        self._denied_actions: list[dict[str, Any]] = []
        self._execution_count: int = 0
        self._last_approval_time: float = 0.0
        self._authorization_state: str = "pending"
        self._authorization_history: list[dict[str, Any]] = []
    
    @property
    def approval_required(self) -> bool:
        return self._approval_required
    
    @property
    def approval_timeout(self) -> float:
        return self._approval_timeout
    
    @property
    def pending_approvals(self) -> dict[str, dict[str, Any]]:
        return self._pending_approvals.copy()
    
    @property
    def approved_actions(self) -> list[dict[str, Any]]:
        return self._approved_actions.copy()
    
    @property
    def denied_actions(self) -> list[dict[str, Any]]:
        return self._denied_actions.copy()
    
    @property
    def execution_count(self) -> int:
        return self._execution_count
    
    @property
    def last_approval_time(self) -> float:
        return self._last_approval_time
    
    @property
    def authorization_state(self) -> str:
        return self._authorization_state
    
    @property
    def authorization_history(self) -> list[dict[str, Any]]:
        return self._authorization_history.copy()
    
    def set_approval_required(self, required: bool) -> None:
        """Set approval required flag."""
        self._approval_required = required
    
    def set_approval_timeout(self, timeout: float) -> None:
        """Set approval timeout."""
        self._approval_timeout = timeout
    
    def clear_pending_approvals(self) -> None:
        """Clear pending approvals."""
        self._pending_approvals.clear()
    
    def clear_approved_actions(self) -> None:
        """Clear approved actions."""
        self._approved_actions.clear()
    
    def clear_denied_actions(self) -> None:
        """Clear denied actions."""
        self._denied_actions.clear()
    
    def clear_history(self) -> None:
        """Clear authorization history."""
        self._authorization_history.clear()
    
    def is_approved(self) -> bool:
        """Check if last action was approved."""
        return len(self._approved_actions) > 0
    
    def is_denied(self) -> bool:
        """Check if last action was denied."""
        return len(self._denied_actions) > 0
    
    def is_pending(self) -> bool:
        """Check if there are pending approvals."""
        return len(self._pending_approvals) > 0
    
    def get_pending_count(self) -> int:
        """Get pending approval count."""
        return len(self._pending_approvals)
    
    def get_last_approval_time(self) -> float:
        """Get last approval time."""
        return self._last_approval_time
    
    def get_time_since_last_approval(self) -> float:
        """Get time since last approval."""
        return time.time() - self._last_approval_time
    
    def is_timeout_expired(self) -> bool:
        """Check if timeout is expired."""
        return self.get_time_since_last_approval() > self.approval_timeout
    
    def request_approval(
        self,
        action: str,
        description: str,
        target: Optional[str] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> str:
        """
        Request approval for an action.
        
        Args:
            action: Action description
            description: Detailed description
            target: Optional target
            context: Optional context
        
        Returns:
            Approval request ID
        """
        request_id = f"req_{int(time.time() * 1000)}"
        
        approval_request = {
            "request_id": request_id,
            "action": action,
            "description": description,
            "target": target,
            "context": context or {},
            "requested_at": time.time(),
            "expires_at": time.time() + self.approval_timeout,
            "status": "pending",
        }
        
        self._pending_approvals[request_id] = approval_request
        self._authorization_state = "pending"
        
        return request_id
    
    def approve(self, request_id: str) -> bool:
        """
        Approve a request.
        
        Args:
            request_id: Request ID
        
        Returns:
            True if approved, False if not found
        """
        if request_id not in self._pending_approvals:
            return False
        
        approval_request = self._pending_approvals[request_id]
        
        approval_record = {
            "request_id": request_id,
            "action": approval_request["action"],
            "description": approval_request["description"],
            "target": approval_request["target"],
            "context": approval_request["context"],
            "requested_at": approval_request["requested_at"],
            "approved_at": time.time(),
            "status": "approved",
        }
        
        self._approved_actions.append(approval_record)
        self._pending_approvals.pop(request_id)
        self._last_approval_time = time.time()
        self._authorization_state = "approved"
        
        self._record_history(approval_record, "approved")
        
        return True
    
    def deny(self, request_id: str) -> bool:
        """
        Deny a request.
        
        Args:
            request_id: Request ID
        
        Returns:
            True if denied, False if not found
        """
        if request_id not in self._pending_approvals:
            return False
        
        approval_request = self._pending_approvals[request_id]
        
        denial_record = {
            "request_id": request_id,
            "action": approval_request["action"],
            "description": approval_request["description"],
            "target": approval_request["target"],
            "context": approval_request["context"],
            "requested_at": approval_request["requested_at"],
            "denied_at": time.time(),
            "status": "denied",
        }
        
        self._denied_actions.append(denial_record)
        self._pending_approvals.pop(request_id)
        self._authorization_state = "denied"
        
        self._record_history(denial_record, "denied")
        
        return True
    
    def cancel(self, request_id: str) -> bool:
        """
        Cancel a pending request.
        
        Args:
            request_id: Request ID
        
        Returns:
            True if cancelled, False if not found
        """
        if request_id not in self._pending_approvals:
            return False
        
        approval_request = self._pending_approvals[request_id]
        
        cancellation_record = {
            "request_id": request_id,
            "action": approval_request["action"],
            "description": approval_request["description"],
            "target": approval_request["target"],
            "context": approval_request["context"],
            "requested_at": approval_request["requested_at"],
            "cancelled_at": time.time(),
            "status": "cancelled",
        }
        
        self._authorization_history.append(cancellation_record)
        self._pending_approvals.pop(request_id)
        self._authorization_state = "pending"
        
        return True
    
    def auto_approve(self, request_id: str) -> bool:
        """
        Auto-approve a request (for no-approval mode).
        
        Args:
            request_id: Request ID
        
        Returns:
            True if auto-approved, False if not found
        """
        if request_id not in self._pending_approvals:
            return False
        
        approval_request = self._pending_approvals[request_id]
        
        approval_record = {
            "request_id": request_id,
            "action": approval_request["action"],
            "description": approval_request["description"],
            "target": approval_request["target"],
            "context": approval_request["context"],
            "requested_at": approval_request["requested_at"],
            "auto_approved_at": time.time(),
            "status": "auto_approved",
        }
        
        self._approved_actions.append(approval_record)
        self._pending_approvals.pop(request_id)
        self._last_approval_time = time.time()
        self._authorization_state = "approved"
        
        self._record_history(approval_record, "auto_approved")
        
        return True
    
    def auto_approve_all(self) -> int:
        """
        Auto-approve all pending requests (for no-approval mode).
        
        Returns:
            Number of auto-approved requests
        """
        count = 0
        request_ids = list(self._pending_approvals.keys())
        
        for request_id in request_ids:
            if self.auto_approve(request_id):
                count += 1
        
        return count
    
    def clear_pending(self) -> int:
        """
        Clear all pending requests.
        
        Returns:
            Number of cleared requests
        """
        count = len(self._pending_approvals)
        self._pending_approvals.clear()
        return count
    
    def get_approval_request(self, request_id: str) -> Optional[dict[str, Any]]:
        """
        Get an approval request.
        
        Args:
            request_id: Request ID
        
        Returns:
            Approval request or None
        """
        return self._pending_approvals.get(request_id)
    
    def get_all_pending(self) -> list[dict[str, Any]]:
        """
        Get all pending requests.
        
        Returns:
            List of pending requests
        """
        return list(self._pending_approvals.values())
    
    def get_approval_status(self, request_id: str) -> Optional[str]:
        """
        Get approval status for a request.
        
        Args:
            request_id: Request ID
        
        Returns:
            Status or None
        """
        request = self._pending_approvals.get(request_id)
        if request:
            return request["status"]
        return None
    
    def get_expired_requests(self) -> list[dict[str, Any]]:
        """
        Get expired requests.
        
        Returns:
            List of expired requests
        """
        expired: list[dict[str, Any]] = []
        current_time = time.time()
        
        for request_id, request in self._pending_approvals.items():
            if request["expires_at"] < current_time:
                expired.append(request)
        
        return expired
    
    def cleanup_expired(self) -> int:
        """
        Clean up expired requests.
        
        Returns:
            Number of cleaned up requests
        """
        expired = self.get_expired_requests()
        for request in expired:
            self._pending_approvals.pop(request["request_id"])
        
        return len(expired)
    
    def _record_history(self, record: dict[str, Any], status: str) -> None:
        """
        Record authorization history.
        
        Args:
            record: Authorization record
            status: Status
        """
        history_record = {
            "timestamp": time.time(),
            "record": record,
            "status": status,
        }
        
        self._authorization_history.append(history_record)
        self._execution_count += 1
    
    def get_summary(self) -> dict[str, Any]:
        """
        Get authorization summary.
        
        Returns:
            Summary dictionary
        """
        return {
            "approval_required": self.approval_required,
            "approval_timeout": self.approval_timeout,
            "pending_count": len(self._pending_approvals),
            "approved_count": len(self._approved_actions),
            "denied_count": len(self._denied_actions),
            "execution_count": self._execution_count,
            "last_approval_time": self._last_approval_time,
            "authorization_state": self._authorization_state,
            "is_timeout_expired": self.is_timeout_expired(),
        }
    
    def to_dict(self) -> dict[str, Any]:
        """Convert authorization state to dictionary."""
        return {
            "approval_required": self.approval_required,
            "approval_timeout": self.approval_timeout,
            "pending_approvals": self._pending_approvals,
            "approved_actions": self._approved_actions,
            "denied_actions": self._denied_actions,
            "execution_count": self._execution_count,
            "last_approval_time": self._last_approval_time,
            "authorization_state": self._authorization_state,
            "authorization_history": self._authorization_history,
        }
    
    def from_dict(self, data: dict[str, Any]) -> None:
        """Restore authorization state from dictionary."""
        if "approval_required" in data:
            self.approval_required = data["approval_required"]
        if "approval_timeout" in data:
            self.approval_timeout = data["approval_timeout"]
        if "pending_approvals" in data:
            self._pending_approvals = data["pending_approvals"]
        if "approved_actions" in data:
            self._approved_actions = data["approved_actions"]
        if "denied_actions" in data:
            self._denied_actions = data["denied_actions"]
        if "execution_count" in data:
            self._execution_count = data["execution_count"]
        if "last_approval_time" in data:
            self._last_approval_time = data["last_approval_time"]
        if "authorization_state" in data:
            self._authorization_state = data["authorization_state"]
        if "authorization_history" in data:
            self._authorization_history = data["authorization_history"]
    
    def __del__(self) -> None:
        """Cleanup on destruction."""
        pass
