//! A read-only dry run of Pi's edit tool. This capability has no policy.

use napi::bindgen_prelude::{Either, FnArgs, Function, FunctionRef, Object, PromiseRaw};
use napi::{Env, Result};

#[napi_derive::napi(object)]
pub struct EditPair {
    pub old_text: String,
    pub new_text: String,
}

#[napi_derive::napi(object)]
pub struct EditContents {
    pub before: String,
    pub after: String,
}

type Input = FnArgs<(String, Vec<EditPair>)>;
pub type EditDryRun = Either<String, EditContents>;
type PendingEdit = PromiseRaw<'static, EditDryRun>;

pub struct EditEngine(FunctionRef<Input, PendingEdit>);

impl EditEngine {
    /// # Errors
    /// The supplied edit capability is present but cannot be bound.
    pub fn from_bridge(bridge: &Object) -> Result<Option<Self>> {
        let Some(run) = bridge.get::<Function<Input, PendingEdit>>("editPreflight")? else {
            return Ok(None);
        };
        Ok(Some(Self(run.create_ref()?)))
    }

    /// # Errors
    /// The host fails to start the edit dry run.
    pub fn dry_run(&self, env: &Env, path: &str, edits: Vec<EditPair>) -> Result<PendingEdit> {
        self.0
            .borrow_back(env)?
            .call(FnArgs::from((path.to_owned(), edits)))
    }
}
