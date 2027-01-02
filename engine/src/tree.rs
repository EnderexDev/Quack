//! The place's tree from Quack's sourcemap ({ name, className, filePaths?, children? }), built
//! straight into a dom. The same rules as the runtime's Luau build: a class this engine does not
//! know is a Folder, a top child that is a service is that service (once, under its own name).

use std::borrow::Cow;

use quack_roblox::{
    document::{Document, DocumentError, DocumentFormat, DocumentKind},
    instance::Instance,
    shared::instance::{class_exists, class_is_a_service},
};
use rbx_dom_weak::{InstanceBuilder, WeakDom, types::Ref};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Node<'a> {
    #[serde(borrow)]
    name: Cow<'a, str>,
    #[serde(borrow)]
    class_name: Cow<'a, str>,
    #[serde(borrow, default)]
    file_paths: Option<Vec<Cow<'a, str>>>,
    #[serde(borrow, default)]
    children: Option<Vec<Node<'a>>>,
}

#[derive(Deserialize)]
struct Root<'a> {
    #[serde(borrow, default)]
    children: Option<Vec<Node<'a>>>,
}

pub struct Tree {
    dom: WeakDom,
    scripts: Vec<(Ref, String)>,
}

pub fn read(path: &str) -> Result<Tree, String> {
    let text = std::fs::read(path).map_err(|e| format!("{path}: {e}"))?;
    // a place may nest deeper than serde_json's own limit of 128; the engine's stack is made for it
    let mut json = serde_json::Deserializer::from_slice(&text);
    json.disable_recursion_limit();
    let root = Root::deserialize(&mut json).map_err(|e| format!("{path}: {e}"))?;
    json.end().map_err(|e| format!("{path}: {e}"))?;

    let mut tree = Tree {
        dom: WeakDom::new(InstanceBuilder::new("ROOT")),
        scripts: Vec::new(),
    };
    let top = tree.dom.root_ref();
    for service in root.children.unwrap_or_default() {
        let is_service = class_is_a_service(&service.class_name) == Some(true);
        let known = if is_service {
            tree.dom.root().children().iter().copied().find(|r| {
                tree.dom
                    .get_by_ref(*r)
                    .is_some_and(|i| i.class == *service.class_name)
            })
        } else {
            None
        };
        let at = known.unwrap_or_else(|| {
            let builder = if is_service {
                InstanceBuilder::new(&*service.class_name)
            } else {
                InstanceBuilder::new(known_class(&service)).with_name(&*service.name)
            };
            tree.dom.insert(top, builder)
        });
        tree.script(&service, at);
        for child in service.children.unwrap_or_default() {
            tree.add(&child, at);
        }
    }
    Ok(tree)
}

fn known_class<'a>(node: &'a Node) -> &'a str {
    if class_exists(&node.class_name) {
        &node.class_name
    } else {
        "Folder"
    }
}

impl Tree {
    fn add(&mut self, node: &Node, parent: Ref) {
        let builder = InstanceBuilder::new(known_class(node)).with_name(&*node.name);
        let at = self.dom.insert(parent, builder);
        self.script(node, at);
        for child in node.children.iter().flatten() {
            self.add(child, at);
        }
    }

    /// Remembers the file of a script
    fn script(&mut self, node: &Node, at: Ref) {
        let file = node
            .file_paths
            .iter()
            .flatten()
            .find(|f| f.ends_with(".luau") || f.ends_with(".lua"));
        if let Some(file) = file {
            self.scripts.push((at, file.replace('\\', "/")));
        }
    }

    /// The `DataModel`, and each script with its file
    pub fn into_instances(self) -> Result<(Instance, Vec<(Instance, String)>), DocumentError> {
        let doc = Document::from((DocumentKind::Place, DocumentFormat::Binary, self.dom));
        let game = doc.into_data_model_instance()?;
        game.share_dom();
        let scripts = self
            .scripts
            .into_iter()
            .map(|(r, file)| (Instance::new(game.dom_id, r), file))
            .collect();
        Ok((game, scripts))
    }
}
