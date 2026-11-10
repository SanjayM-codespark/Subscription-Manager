class ProviderError(Exception):
    """permanent errors are never retried"""

    def __init__(self, message: str, permanent: bool = False):
        super().__init__(message)
        self.permanent = permanent
