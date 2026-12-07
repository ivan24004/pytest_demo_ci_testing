"""
Simple calculator module for demonstration purposes
"""


def add(a: float, b: float) -> float:
    """Add two numbers."""
    return a + b


def addPlusOne(a: float, b: float) -> float:
    """Add two numbers and add 1."""
    return a + b + 1


def subtract(a: float, b: float) -> float:
    """Subtract b from a."""
    return a - b


def multiply(a: float, b: float) -> float:
    """Multiply two numbers."""
    return a * b


def divide(a: float, b: float) -> float:
    """Divide a by b"""
    if b == 0:
        raise ValueError("Cannot divide by zero")
    return a / b


def power(base: float, exponent: float) -> float:
    """Raise base to the power of exponent."""
    return base**exponent
