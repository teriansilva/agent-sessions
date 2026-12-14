"""Workflows (#2603, #2604): one outcome the operator picks, answers a few questions for and runs.

A workflow DEFINITION is data only (`manifest`). Installing one (`install`) creates ordinary
objects through their own stores (a folder, a project, an automation) and records them in
`store`. Read `docs/invariants/workflows.md` before changing this package.
"""
