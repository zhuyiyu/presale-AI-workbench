"""Hermes native platform plugin for the Work Dashboard relay."""

from .adapter import WorkAdapter, check_requirements


def register(ctx):
    """Register the Work Dashboard platform adapter with Hermes."""
    ctx.register_platform(
        name="workdashboard",
        label="Work Dashboard",
        adapter_factory=WorkAdapter,
        check_fn=check_requirements,
    )


__all__ = ["register"]
