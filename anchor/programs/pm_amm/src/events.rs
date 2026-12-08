//! Anchor events for the binary-market lifecycle.
//!
//! Emitted with `emit!` (`sol_log_data`), so they show up as `Program data:`
//! log lines, including when the instruction runs as a CPI from another
//! program. Indexers can follow markets, liquidity, trades and settlement
//! without decoding instruction data.
//!
//! Fixed-point fields (`shares`, `total_lp_shares`, `reserve_*`, `price_yes`)
//! carry the raw bits of the program's `I80F48` values, the same encoding as
//! the matching `Market` / `LpPosition` fields. Token amounts are raw `u64`
//! base units of the collateral mint (YES/NO mints share its decimals).

use anchor_lang::prelude::*;

use crate::instructions::swap::SwapDirection;
use crate::state::{Market, Side};

/// A new binary market exists (`initialize_market` and every vault launch).
#[event]
pub struct MarketInitialized {
    pub market: Pubkey,
    pub market_id: u64,
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub end_ts: i64,
    pub initial_price_bps: u16,
    /// GroupMarket the market is a leg of, `Pubkey::default()` if standalone.
    pub group: Pubkey,
    pub name: String,
}

impl MarketInitialized {
    pub fn from_market(key: Pubkey, m: &Market) -> Self {
        Self {
            market: key,
            market_id: m.market_id,
            authority: m.authority,
            collateral_mint: m.collateral_mint,
            yes_mint: m.yes_mint,
            no_mint: m.no_mint,
            end_ts: m.end_ts,
            initial_price_bps: m.initial_price_bps,
            group: m.group,
            name: m.name_str().to_string(),
        }
    }
}

#[event]
pub struct LiquidityDeposited {
    pub market: Pubkey,
    pub owner: Pubkey,
    /// Collateral moved into the market vault.
    pub amount: u64,
    /// LP shares minted to `owner`.
    pub shares: u128,
    /// Entry-side surplus credited to the position (minted on claim/withdraw).
    pub excess_yes: u64,
    pub excess_no: u64,
    pub total_lp_shares: u128,
    pub reserve_yes: u128,
    pub reserve_no: u128,
}

#[event]
pub struct LiquidityWithdrawn {
    pub market: Pubkey,
    pub owner: Pubkey,
    /// LP shares burned.
    pub shares: u128,
    /// YES / NO minted to `owner` by this withdrawal (everything it paid out).
    pub yes_amount: u64,
    pub no_amount: u64,
    pub total_lp_shares: u128,
    pub reserve_yes: u128,
    pub reserve_no: u128,
}

#[event]
pub struct Swapped {
    pub market: Pubkey,
    /// Signer of the swap (a PDA when the swap is a CPI from another program).
    pub trader: Pubkey,
    pub direction: SwapDirection,
    /// `amount_in` as passed (USDC-in: gross, fee included).
    pub amount_in: u64,
    /// Tokens or collateral received by the trader, net of the fee.
    pub amount_out: u64,
    /// Total swap fee in collateral (DAO + creator halves; 0 for YES<->NO).
    /// A creator swapping without `creator_usdc` keeps the creator half.
    pub fee: u64,
    pub reserve_yes: u128,
    pub reserve_no: u128,
    /// YES price after the trade.
    pub price_yes: u128,
}

/// Emitted by every path that resolves a market (`resolve_market`,
/// `resolve_group_leg`, `resolve_bet_vault`).
#[event]
pub struct MarketResolved {
    pub market: Pubkey,
    pub winning_side: Side,
}

#[event]
pub struct WinningsClaimed {
    pub market: Pubkey,
    pub owner: Pubkey,
    /// Winning tokens burned = collateral paid out (1:1).
    pub payout: u64,
    /// Losing tokens burned (worth 0).
    pub losing_burned: u64,
}

#[event]
pub struct PairRedeemed {
    pub market: Pubkey,
    pub owner: Pubkey,
    /// YES + NO pairs burned = collateral paid out.
    pub amount: u64,
}

#[event]
pub struct LpResidualsClaimed {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_market_initialized_from_market() {
        let mut name = [0u8; 64];
        name[..11].copy_from_slice(b"Will it go?");
        let mut m = Market::try_deserialize_unchecked(&mut &[0u8; Market::LEN][..]).unwrap();
        m.authority = Pubkey::new_unique();
        m.market_id = 7;
        m.collateral_mint = Pubkey::new_unique();
        m.yes_mint = Pubkey::new_unique();
        m.no_mint = Pubkey::new_unique();
        m.end_ts = 2;
        m.name = name;
        m.initial_price_bps = 3000;
        m.group = Pubkey::new_unique();
        let key = Pubkey::new_unique();
        let e = MarketInitialized::from_market(key, &m);
        assert_eq!(e.market, key);
        assert_eq!(e.market_id, 7);
        assert_eq!(e.authority, m.authority);
        assert_eq!(e.collateral_mint, m.collateral_mint);
        assert_eq!((e.yes_mint, e.no_mint), (m.yes_mint, m.no_mint));
        assert_eq!(e.end_ts, 2);
        assert_eq!(e.initial_price_bps, 3000);
        assert_eq!(e.group, m.group);
        assert_eq!(e.name, "Will it go?", "zero padding trimmed");
    }
}
