//! Close a resolved market once nothing can be claimed from it any more.
//! Authority only.
//!
//! Sweeps the collateral left in the vault (rounding dust no token or LP
//! position can claim) to `collateral_destination`, closes the vault token
//! account and the Market account, and sends their rent to `recipient`.
//!
//! The YES/NO mints and their Metaplex metadata stay: classic SPL Token mints
//! cannot be closed, and the metadata accounts belong to Token Metadata. The
//! mints staying also means the market's address can never be re-created:
//! every instruction that creates a Market `init`s its YES mint at
//! `[b"yes_mint", market]`, which would fail.
//!
//! Closing is allowed only when nobody can still be paid from the market:
//!   1. it is resolved, and not a leg of a GroupMarket (a group vault can
//!      still mint leg tokens to committers who have not claimed yet);
//!   2. the winning mint's supply is 0 — every winning token was redeemed;
//!   3. `remaining_accounts` are all of its LP positions (their shares add up
//!      to `total_lp_shares`, so every commitment-vault committer has also
//!      claimed theirs) and none of them can still claim anything on the
//!      winning side.
//!
//! After resolution `swap`, `deposit_liquidity` and `withdraw_liquidity` are
//! rejected, so with 2 and 3 no winning token can ever be minted again. Losing
//! tokens are worth 0 (`claim_winnings` pays the winning side only, and
//! `redeem_pair` needs a winning token for each pair), so their holders lose
//! nothing; they can still burn them and close their token accounts with the
//! SPL Token program directly.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Mint, Token, TokenAccount, Transfer};
use fixed::types::I80F48;

use crate::errors::PmAmmError;
use crate::state::{LpPosition, Market, Side};

#[derive(Accounts)]
pub struct CloseMarket<'info> {
    pub signer: Signer<'info>,

    #[account(
        mut,
        close = recipient,
        has_one = yes_mint,
        has_one = no_mint,
        has_one = vault,
        constraint = market.authority == signer.key() @ PmAmmError::Unauthorized,
    )]
    pub market: Box<Account<'info, Market>>,

    pub yes_mint: Box<Account<'info, Mint>>,

    pub no_mint: Box<Account<'info, Mint>>,

    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,

    /// Receives the collateral left in the vault.
    #[account(
        mut,
        constraint = collateral_destination.mint == market.collateral_mint @ PmAmmError::InvalidVault,
    )]
    pub collateral_destination: Box<Account<'info, TokenAccount>>,

    /// CHECK: only receives lamports (the rent of `market` and `vault`).
    #[account(mut)]
    pub recipient: UncheckedAccount<'info>,

    pub token_program: Program<'info, Token>,
}

/// `remaining_accounts`: every LpPosition of the market, sorted by address
/// (ascending bytes), read-only. Empty if the market never had liquidity or
/// every LP withdrew before resolution.
pub fn handler(ctx: Context<CloseMarket>) -> Result<()> {
    let market = &ctx.accounts.market;
    require!(market.resolved, PmAmmError::MarketNotResolved);
    require!(
        !market.is_attached_to_group(),
        PmAmmError::GroupLegNotClosable
    );
    let side = market
        .get_winning_side()
        .ok_or(PmAmmError::MarketNotResolved)?;

    let winning_supply = match side {
        Side::Yes => ctx.accounts.yes_mint.supply,
        Side::No => ctx.accounts.no_mint.supply,
    };
    require!(winning_supply == 0, PmAmmError::MarketHasOpenClaims);

    let mut positions = Vec::with_capacity(ctx.remaining_accounts.len());
    for info in ctx.remaining_accounts.iter() {
        let lp = Account::<LpPosition>::try_from(info)?;
        positions.push((info.key(), lp.into_inner()));
    }
    check_lp_positions(market, &market.key(), &positions, side)?;

    // Sweep what is left, then close the vault (the market PDA owns it).
    let id_bytes = market.market_id.to_le_bytes();
    let bump = [market.bump];
    let seeds: &[&[u8]] = &[Market::SEED, &id_bytes, &bump];
    let tp = ctx.accounts.token_program.key();
    let left = ctx.accounts.vault.amount;
    if left > 0 {
        token::transfer(
            CpiContext::new_with_signer(
                tp,
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.collateral_destination.to_account_info(),
                    authority: ctx.accounts.market.to_account_info(),
                },
                &[seeds],
            ),
            left,
        )?;
    }
    token::close_account(CpiContext::new_with_signer(
        tp,
        CloseAccount {
            account: ctx.accounts.vault.to_account_info(),
            destination: ctx.accounts.recipient.to_account_info(),
            authority: ctx.accounts.market.to_account_info(),
        },
        &[seeds],
    ))?;

    // The Market account itself is closed to `recipient` by `close = recipient`.
    msg!(
        "Market {} closed: {} collateral swept",
        ctx.accounts.market.market_id,
        left
    );
    Ok(())
}

/// `positions` must be every LP position of `market`: sorted by address with
/// no duplicates, all for this market, shares adding up to `total_lp_shares`.
/// None of them may still have anything to claim on the winning side.
pub fn check_lp_positions(
    market: &Market,
    market_key: &Pubkey,
    positions: &[(Pubkey, LpPosition)],
    side: Side,
) -> Result<()> {
    let mut shares: u128 = 0;
    let mut prev: Option<&Pubkey> = None;
    for (key, lp) in positions {
        require!(prev.is_none_or(|p| p < key), PmAmmError::InvalidLpPositions);
        prev = Some(key);
        require!(lp.market == *market_key, PmAmmError::InvalidLpPositions);
        shares = shares
            .checked_add(lp.shares)
            .ok_or(PmAmmError::MathOverflow)?;
        require!(
            winning_claim(market, lp, side) == 0,
            PmAmmError::MarketHasOpenClaims
        );
    }
    require!(
        shares == market.total_lp_shares,
        PmAmmError::InvalidLpPositions
    );
    Ok(())
}

/// Winning tokens `claim_lp_residuals` would still mint for this position:
/// `shares * (market per-share total - position checkpoint)`, floored, plus
/// the position's entry-side surplus — the same amounts it computes.
fn winning_claim(market: &Market, lp: &LpPosition, side: Side) -> u64 {
    let (per_share, checkpoint, surplus) = match side {
        Side::Yes => (
            market.cum_yes_per_share_fixed(),
            lp.yes_per_share_checkpoint,
            lp.excess_yes,
        ),
        Side::No => (
            market.cum_no_per_share_fixed(),
            lp.no_per_share_checkpoint,
            lp.excess_no,
        ),
    };
    let delta = per_share - I80F48::from_bits(checkpoint as i128);
    (delta * I80F48::from_bits(lp.shares as i128))
        .max(I80F48::ZERO)
        .to_num::<u64>()
        .saturating_add(surplus)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(x: f64) -> u128 {
        I80F48::from_num(x).to_bits() as u128
    }

    /// A resolved (YES) market with the given LP totals; every other field 0.
    fn market(total_shares: f64, cum_yes: f64, cum_no: f64) -> Market {
        let mut m = Market::try_deserialize_unchecked(&mut &[0u8; Market::LEN][..]).unwrap();
        m.cum_yes_per_share = f(cum_yes);
        m.cum_no_per_share = f(cum_no);
        m.total_lp_shares = f(total_shares);
        m.resolved = true;
        m.winning_side = 1;
        m
    }

    /// A position that claimed everything at (cp_yes, cp_no).
    fn lp(market_key: Pubkey, shares: f64, cp_yes: f64, cp_no: f64) -> LpPosition {
        LpPosition {
            owner: Pubkey::new_unique(),
            market: market_key,
            shares: f(shares),
            collateral_deposited: 0,
            yes_per_share_checkpoint: f(cp_yes),
            no_per_share_checkpoint: f(cp_no),
            bump: 0,
            excess_yes: 0,
            excess_no: 0,
        }
    }

    fn sorted(mut v: Vec<(Pubkey, LpPosition)>) -> Vec<(Pubkey, LpPosition)> {
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    }

    fn check(m: &Market, key: &Pubkey, v: &[(Pubkey, LpPosition)]) -> Result<()> {
        check_lp_positions(m, key, v, Side::Yes)
    }

    #[test]
    fn test_all_positions_settled_ok() {
        let key = Pubkey::new_unique();
        let m = market(300.0, 0.5, 0.25);
        let v = sorted(vec![
            (Pubkey::new_unique(), lp(key, 100.0, 0.5, 0.25)),
            (Pubkey::new_unique(), lp(key, 200.0, 0.5, 0.25)),
        ]);
        assert!(check(&m, &key, &v).is_ok());
    }

    #[test]
    fn test_no_liquidity_ok() {
        let key = Pubkey::new_unique();
        assert!(check(&market(0.0, 0.0, 0.0), &key, &[]).is_ok());
    }

    #[test]
    fn test_missing_position_rejected() {
        let key = Pubkey::new_unique();
        let m = market(300.0, 0.5, 0.25);
        let v = vec![(Pubkey::new_unique(), lp(key, 100.0, 0.5, 0.25))];
        assert_eq!(
            check(&m, &key, &v).unwrap_err(),
            PmAmmError::InvalidLpPositions.into()
        );
    }

    #[test]
    fn test_duplicate_or_unsorted_rejected() {
        let key = Pubkey::new_unique();
        let m = market(200.0, 0.5, 0.25);
        let a = (Pubkey::new_unique(), lp(key, 100.0, 0.5, 0.25));
        // Same position twice would double-count its shares.
        let dup = vec![a.clone(), a.clone()];
        assert_eq!(
            check(&m, &key, &dup).unwrap_err(),
            PmAmmError::InvalidLpPositions.into()
        );
        let b = (Pubkey::new_unique(), lp(key, 100.0, 0.5, 0.25));
        let mut rev = sorted(vec![a, b]);
        rev.reverse();
        assert_eq!(
            check(&m, &key, &rev).unwrap_err(),
            PmAmmError::InvalidLpPositions.into()
        );
    }

    #[test]
    fn test_position_of_other_market_rejected() {
        let key = Pubkey::new_unique();
        let m = market(100.0, 0.5, 0.25);
        let v = vec![(
            Pubkey::new_unique(),
            lp(Pubkey::new_unique(), 100.0, 0.5, 0.25),
        )];
        assert_eq!(
            check(&m, &key, &v).unwrap_err(),
            PmAmmError::InvalidLpPositions.into()
        );
    }

    #[test]
    fn test_unclaimed_winning_residuals_rejected() {
        let key = Pubkey::new_unique();
        let m = market(100.0, 0.5, 0.25);
        // Checkpoint behind the market: 100 * (0.5 - 0.4) = 10 YES unclaimed.
        let v = vec![(Pubkey::new_unique(), lp(key, 100.0, 0.4, 0.25))];
        assert_eq!(
            check(&m, &key, &v).unwrap_err(),
            PmAmmError::MarketHasOpenClaims.into()
        );
    }

    #[test]
    fn test_unclaimed_winning_surplus_rejected() {
        let key = Pubkey::new_unique();
        let m = market(100.0, 0.5, 0.25);
        let mut p = lp(key, 100.0, 0.5, 0.25);
        p.excess_yes = 1;
        let v = vec![(Pubkey::new_unique(), p)];
        assert_eq!(
            check(&m, &key, &v).unwrap_err(),
            PmAmmError::MarketHasOpenClaims.into()
        );
    }

    #[test]
    fn test_losing_side_claims_do_not_block() {
        let key = Pubkey::new_unique();
        let m = market(100.0, 0.5, 0.25);
        // YES won; unclaimed NO (residuals + surplus) is worth nothing.
        let mut p = lp(key, 100.0, 0.5, 0.0);
        p.excess_no = 5;
        let v = vec![(Pubkey::new_unique(), p)];
        assert!(check(&m, &key, &v).is_ok());
        // The same position blocks a NO-won market.
        assert_eq!(
            check_lp_positions(&m, &key, &v, Side::No).unwrap_err(),
            PmAmmError::MarketHasOpenClaims.into()
        );
    }

    #[test]
    fn test_sub_unit_pending_does_not_block() {
        let key = Pubkey::new_unique();
        let m = market(1.0, 0.5, 0.25);
        // 1 share * 0.5 pending floors to 0: claim_lp_residuals mints nothing.
        let v = vec![(Pubkey::new_unique(), lp(key, 1.0, 0.0, 0.25))];
        assert!(check(&m, &key, &v).is_ok());
    }
}
