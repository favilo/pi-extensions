//! ECMAScript code-unit matching, called from the isolated matcher worker.

use napi_derive::napi;
use regress::Regex;

#[napi(string_enum = "snake_case")]
pub enum MatchOutcome {
    Match,
    NoMatch,
}

pub(crate) fn match_pattern(
    pattern: &[u16],
    subject: &[u16],
) -> Result<MatchOutcome, regress::Error> {
    let regex = Regex::from_unicode(pattern.iter().copied().map(u32::from), "")?;
    Ok(if regex.find_from_ucs2(subject, 0).next().is_some() {
        MatchOutcome::Match
    } else {
        MatchOutcome::NoMatch
    })
}
