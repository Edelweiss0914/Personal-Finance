# Synthetic legacy backup fixtures

`reconciliation-baseline-source-0013.zip` and `reconciliation-baseline-source-0015.zip` were generated from `tests.test_backup_format.sample_rows()` and fixed `NOW` using the unchanged serializer at commit `d457c14fbf3c7ece9be6d7c51f7862d2007f5493` before implementing0016.

They contain only existing synthetic test values, no operational records, credentials or auth tables. Their purpose is to verify old ZIP contracts independently of the new serializer. Do not replace them with exports from a real finance database.
