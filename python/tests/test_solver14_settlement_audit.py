import importlib.util
from pathlib import Path

source = Path(__file__).resolve().parents[2] / 'scripts/engine/solver14-settlement-audit.py'
spec = importlib.util.spec_from_file_location('settlement_audit', source)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


def point(status='exact', **overrides):
    return dict(batch=2, through=12, refined=True, status=status,
                coverage={'status': 'complete', 'exhaustiveSources': True},
                candidates={'identity:c0': ['A', 'B']}, **overrides)


def test_paused_or_incomplete_is_not_finished():
    assert audit.readiness(point('incomplete'), point()) == '1号尚未完成'


def test_same_count_different_command_is_not_aligned():
    other = point()
    other['batch'] = 3
    assert audit.readiness(point(), other) == '输入位置不同'


def test_partial_four_is_pending():
    other = point()
    other['coverage'] = {'status': 'partial', 'exhaustiveSources': False}
    assert audit.readiness(point(), other) == '4号尚未完成'


def test_missing_is_not_equal():
    assert audit.delta(point(), None) is None
    assert audit.readiness(point(), None) == '缺失快照'


def test_order_is_not_a_candidate_difference():
    other = point()
    other['candidates']['identity:c0'].reverse()
    assert audit.delta(point(), other) == []


def test_completed_marginals_do_not_claim_joint_or_settlement_completion():
    assert audit.readiness(point(), point()) == '双方单项核验完成'


def test_do_not_compare_half_of_simultaneous_settlement():
    history = [{'sequence': i, 'simultaneousGroup': 1, 'simultaneousSize': 2}
               for i in [1, 2]]
    assert not audit.group_complete(history, 1)
    assert audit.group_complete(history, 2)


def test_unclosed_legacy_group_is_not_certified():
    assert not audit.group_complete([{'sequence': 1, 'simultaneousGroup': 1}], 1)


def test_auxiliary_internal_fields_do_not_create_identity_differences():
    other = point()
    other['candidates']['internal:queue'] = ['pending']
    assert audit.delta(point(), other) == []
