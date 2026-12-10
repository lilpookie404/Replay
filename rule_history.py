"""Trusted next-open accounting for supplied decisions; no rule execution."""

import math
from decimal import Decimal, DecimalException


def account_history(bars: list[dict], decisions: list[str], starting_cash: float) -> dict:
    """Account for validated, ordered daily date/Open/Close bars without fees.

    Start in cash. Each decision is made at its bar's close, after the previous
    decision fills at this bar's Open. Buy whole shares with available cash;
    sell the entire position. An unaffordable buy has no fill. Reject actions
    impossible at the decision close, including on the unfilled final bar.

    Return daily date/cash/shares/equity rows and actual fills with decision_date,
    fill_date, action, shares, and price. Monetary outputs are floats; internal
    decimal arithmetic avoids binary rounding changing whole-share purchases.
    Unsupported arithmetic or non-finite monetary outputs raise ValueError.
    Bar validation belongs to the caller; this function never runs Python rules.
    """
    if not bars or len(decisions) != len(bars):
        raise ValueError("Provide nonempty bars and one decision per bar.")
    if any(action not in ("buy", "sell", "hold") for action in decisions):
        raise ValueError("Each decision must be buy, sell, or hold.")
    try:
        valid_cash = (type(starting_cash) in (int, float)
                      and starting_cash > 0 and math.isfinite(starting_cash))
    except OverflowError:
        valid_cash = False
    if not valid_cash:
        raise ValueError("starting_cash must be a positive finite number.")

    cash = Decimal(str(starting_cash))
    shares = 0
    daily = []
    trades = []
    try:
        for index, (bar, decision) in enumerate(zip(bars, decisions)):
            if index:
                action = decisions[index - 1]
                price = Decimal(str(bar["Open"]))
                quantity = 0
                if action == "buy":
                    quantity = int(cash // price)
                    cash -= quantity * price
                    shares = quantity
                elif action == "sell":
                    quantity = shares
                    cash += quantity * price
                    shares = 0
                if quantity:
                    trades.append({
                        "decision_date": bars[index - 1]["date"],
                        "fill_date": bar["date"], "action": action,
                        "shares": quantity, "price": float(price),
                    })

            if (decision == "buy" and shares) or (decision == "sell" and not shares):
                raise ValueError(f"Decision on {bar['date']} is invalid for the current position.")
            closing_cash = float(cash)
            equity = float(cash + shares * Decimal(str(bar["Close"])))
            if not math.isfinite(closing_cash) or not math.isfinite(equity):
                raise ValueError("Calculation exceeds numeric limits for finite monetary outputs.")
            daily.append({
                "date": bar["date"], "cash": closing_cash, "shares": shares,
                "equity": equity,
            })
    except (DecimalException, OverflowError):
        raise ValueError("Calculation exceeds numeric limits for finite monetary outputs.") from None

    return {"daily": daily, "trades": trades}
